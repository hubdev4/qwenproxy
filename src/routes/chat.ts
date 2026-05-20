/*
 * File: chat.ts
 * Project: qwenproxy
 * Author: Pedro Farias
 * Created: 2026-05-09
 * 
 * Last Modified: Sat May 09 2026
 * Modified By: Pedro Farias
 */

import { Context } from 'hono';
import { stream as honoStream } from 'hono/streaming';
import { v4 as uuidv4 } from 'uuid';
import { createQwenStream, updateSessionParent } from '../services/qwen.ts';
import { OpenAIRequest, ChoiceDelta, Message } from '../utils/types.ts';
import { registry } from '../tools/registry.ts';
import type { FunctionToolDefinition } from '../tools/types.ts';
import { robustParseJSON } from '../utils/json.ts';
import { StreamingToolParser } from '../tools/parser.ts';
import { devLog, hashText, snippet } from '../utils/logger.ts';

function getIncrementalDelta(oldStr: string, newStr: string): string {
  if (!oldStr) return newStr;
  if (newStr === oldStr) return '';
  if (newStr.startsWith(oldStr)) return newStr.substring(oldStr.length);
  // If it doesn't start with oldStr, assume it's a delta
  return newStr;
}

function parseQwenErrorPayload(raw: string): { message: string; status: number } | null {
  const text = raw.trim();
  if (!text || text.startsWith('data: ')) return null;

  try {
    const payload = JSON.parse(text);
    if (payload && payload.success === false) {
      const code = payload.data?.code || payload.code || 'UpstreamError';
      const details = payload.data?.details || payload.message || 'Qwen returned an error';
      const wait = payload.data?.num !== undefined ? ` Wait about ${payload.data.num} hour(s) before trying again.` : '';
      const status = code === 'RateLimited' ? 429 : 502;
      return { message: `Qwen upstream error: ${code}: ${details}.${wait}`, status };
    }
    if (payload && payload.error) {
      const msg = typeof payload.error === 'string' ? payload.error : (payload.error.message || JSON.stringify(payload.error));
      return { message: `Qwen upstream error: ${msg}`, status: 502 };
    }
  } catch {
    // Non-SSE, non-JSON upstream body. Keep this as an explicit bad gateway
    // instead of silently returning an empty assistant message.
    return { message: `Qwen upstream returned non-SSE response: ${text.slice(0, 300)}`, status: 502 };
  }

  return null;
}

export async function chatCompletions(c: Context) {
  const requestId = uuidv4();
  try {
    const body: OpenAIRequest = await c.req.json();
    const isStream = body.stream ?? false;
    
    // Extract the prompt
    let prompt = '';
    const messages = body.messages || [];
    let systemPrompt = '';
    
    const toolCallNamesById = new Map<string, string>();
    const latestMessage = messages[messages.length - 1] as any;
    const latestIsToolResult = latestMessage?.role === 'tool' || latestMessage?.role === 'function';

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      let contentStr = '';
      if (Array.isArray(msg.content)) {
        contentStr = msg.content.map((c: any) => c.text || JSON.stringify(c)).join('\n');
      } else if (typeof msg.content === 'object' && msg.content !== null) {
        contentStr = JSON.stringify(msg.content);
      } else {
        contentStr = msg.content || '';
      }

      if (msg.role === 'system') {
        systemPrompt += contentStr + '\n\n';
      } else if (msg.role === 'user') {
        prompt += `<|user|>\n${contentStr}\n<|end|>\n\n`;
      } else if (msg.role === 'assistant') {
        let assistantContent = contentStr;
        if ((msg as any).reasoning_content) {
          assistantContent = `<think>\n${(msg as any).reasoning_content}\n</think>\n${assistantContent}`;
        }
        if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
           for (const tc of msg.tool_calls) {
             let args = tc.function?.arguments || '{}';
             if (typeof args !== 'string') args = JSON.stringify(args);
             if (tc.id && tc.function?.name) toolCallNamesById.set(tc.id, tc.function.name);
             assistantContent += `\nতত{"name": "${tc.function?.name}", "arguments": ${args}}✨`;
           }
        }
        prompt += `<|assistant|>\n${assistantContent.trim()}\n<|end|>\n\n`;
      } else if (msg.role === 'tool' || msg.role === 'function') {
        const toolName = msg.name || (msg.tool_call_id ? toolCallNamesById.get(msg.tool_call_id) : undefined) || 'tool';
        prompt += `<|tool_result name="${toolName}"${msg.tool_call_id ? ` id="${msg.tool_call_id}"` : ''}|>\n${contentStr}\n<|end|>\n\n`;
      }
    }

    if (latestIsToolResult) {
      prompt += `Instruction: The <|tool_result|> blocks above are results from tools you requested. Use those results now to answer the latest user request. Do not repeat the same tool call unless another tool result is genuinely needed. Do not output an empty answer.\n\n`;
    }

    // Inject tools instructions
    const bodyAny = body as any;
    if (bodyAny.tools && Array.isArray(bodyAny.tools) && bodyAny.tools.length > 0) {
      // Better formatting for tools
      const formattedTools = bodyAny.tools.map((t: any) => {
        if (t.type === 'function') {
          return {
            name: t.function.name,
            description: t.function.description || '',
            parameters: t.function.parameters
          };
        }
        return t;
      });
      const toolsJson = JSON.stringify(formattedTools, null, 2);
      
      systemPrompt += `\n\n# TOOLS AVAILABLE\nYou have access to the following tools:\n${toolsJson}\n\n# TOOL CALLING FORMAT (MANDATORY)\nTo use a tool, you MUST output a JSON object wrapped EXACTLY in these tags:\nতত\n{"name": "tool_name", "arguments": {"param_name": "value"}}✨\n\nEXAMPLE OF MULTIPLE TOOL CALLS:\nতত\n{"name": "read_file", "arguments": {"path": "file1.txt"}}✨\nতত\n{"name": "read_file", "arguments": {"path": "file2.txt"}}✨\n\nCRITICAL RULES:\n1. ONLY use the tags above for tool calling. NEVER output raw JSON without tags.\n2. You can call multiple tools by outputting multiple তত blocks consecutively.\n3. Do NOT output any other text (explanations, chat, etc.) after your তত blocks. Wait for the user to provide the tool response.\n4. The JSON inside the tags MUST be valid and include ALL required braces and the "arguments" field.\n5. If you need to use a tool, do it IMMEDIATELY without preamble.\n\n`;
      
      if (bodyAny.tool_choice && typeof bodyAny.tool_choice === 'object' && bodyAny.tool_choice.function) {
        const forcedTool = bodyAny.tool_choice.function.name;
        systemPrompt += `CRITICAL: You MUST call the tool "${forcedTool}" in this response.\n\n`;
      }
    }

    const finalPrompt = systemPrompt ? `${systemPrompt}\n${prompt}` : prompt;

    const requestedModel = body.model;
    
    // A session is new if it doesn't have any assistant messages yet.
    // This handles cases where the first request has [System, User] messages.
    const isNewSession = !messages.some(m => m.role === 'assistant');
    // Tool-result continuations are self-contained OpenAI transcripts. Do not
    // continue the browser/Qwen parent thread whose last visible assistant turn
    // was internal tool-call markup; it can cause Qwen to return an empty turn.
    // Also force fresh parent for any conversation that has prior tool-call
    // history — the accumulated Qwen parent thread is unreliable after tool turns.
    const hasAnyToolHistory = messages.some((m: any) => m.role === 'tool' || m.role === 'function'
      || (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0));
    const forceFreshUpstreamParent = isNewSession || latestIsToolResult || hasAnyToolHistory;

    // qwen3.7 preview currently hangs/returns empty turns on tool-history
    // continuations. Keep the public response model unchanged, but route those
    // unstable upstream continuation turns to the stable qwen3.6 no-thinking
    // backend from the first attempt instead of waiting for an empty retry.
    const upstreamModel = requestedModel.includes('3.7') && hasAnyToolHistory
      ? 'qwen3.6-plus-no-thinking'
      : requestedModel;
    const isThinkingModel = !upstreamModel.includes('no-thinking');

    devLog('chat.request.received', {
      requestId,
      model: requestedModel,
      upstreamModel,
      stream: isStream,
      messageCount: messages.length,
      roles: messages.map((m: any) => m.role),
      toolCount: Array.isArray((body as any).tools) ? (body as any).tools.length : 0,
      toolChoice: (body as any).tool_choice || null,
      isThinkingModel,
      isNewSession,
      latestIsToolResult,
      hasAnyToolHistory,
      forceFreshUpstreamParent,
      systemChars: systemPrompt.length,
      promptChars: finalPrompt.length,
      promptHash: hashText(finalPrompt),
      promptSnippet: snippet(finalPrompt, 1200)
    });

    // Empty response retry logic
    let stream: ReadableStream;
    let uiSessionId = '';
    let retries = 3;
    while (retries > 0) {
      try {
        devLog('chat.upstream.attempt', { requestId, attempt: 4 - retries, retriesRemaining: retries - 1 });
        // If it's a new session, force parent_message_id to null
        const result = await createQwenStream(finalPrompt, isThinkingModel, upstreamModel, forceFreshUpstreamParent ? null : undefined, requestId);
        stream = result.stream;
        uiSessionId = result.uiSessionId;
        devLog('chat.upstream.connected', { requestId, uiSessionId: uiSessionId ? '[present]' : '[empty]' });
        break; // Success
      } catch (err: any) {
        retries--;
        devLog('chat.upstream.attempt_failed', { requestId, message: err?.message || String(err), retriesLeft: retries });
        if (retries === 0) throw err;
        // Wait a bit before retrying
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    const completionId = 'chatcmpl-' + uuidv4();

    // Retry logic: Qwen occasionally returns empty streams, especially in
    // multi-turn conversations.  Retry up to EMPTY_RETRIES times with a fresh
    // upstream parent when both content and tool_calls are empty.
    const EMPTY_RETRIES = 2;

    if (!isStream) {
      let attempt = 0;
      while (true) {
        attempt++;
        const reader = stream!.getReader();
        const decoder = new TextDecoder();

        let currentThoughtIndex = 0;
        let reasoningBuffer = '';
        let answerBuffer = '';
        let lastFullContent = '';
        const toolParser = new StreamingToolParser();
        const toolCallsOut: any[] = [];
        let buffer = '';
        let completionTokens = 0;
        let promptTokens = Math.ceil(finalPrompt.length / 3.5);
        let lastDataTime = Date.now();
        const STREAM_READ_TIMEOUT_MS = 15_000; // 15s per read
        while (true) {
          const readPromise = reader.read();
          const timeoutPromise = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Stream read timeout')), STREAM_READ_TIMEOUT_MS)
          );
          let result: any;
          try {
            result = await Promise.race([readPromise, timeoutPromise]);
          } catch (te: any) {
            devLog('chat.stream_read_timeout', { requestId, attempt, elapsedSinceData: Date.now() - lastDataTime });
            break; // treat as stream end — will trigger retry if content is empty
          }
          const { done, value } = result;
          if (done) break;
          lastDataTime = Date.now();

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data: ')) continue;

            const dataStr = trimmed.slice(6);
            if (dataStr === '[DONE]') continue;
            try {
              const chunk = JSON.parse(dataStr);

              if (chunk['response.created'] && chunk['response.created'].response_id) {
                updateSessionParent(uiSessionId, chunk['response.created'].response_id);
              } else if (chunk.response_id) {
                updateSessionParent(uiSessionId, chunk.response_id);
              }

              if (chunk.usage) {
                if (chunk.usage.output_tokens) completionTokens = chunk.usage.output_tokens;
                if (chunk.usage.input_tokens) promptTokens = chunk.usage.input_tokens;
              }

              let vStr = '';
              let foundStr = false;
              let isThinkingChunk = false;

              if (chunk.choices && chunk.choices[0] && chunk.choices[0].delta) {
                const delta = chunk.choices[0].delta;
                // Log first few chunks for diagnostics
                if (completionTokens === 0 && !delta.phase) {
                  devLog('chat.chunk_no_phase', { requestId, deltaKeys: Object.keys(delta), contentLen: (delta.content || '').length });
                }

                if (delta.phase === 'thinking_summary') {
                  isThinkingChunk = true;
                  if (delta.extra && delta.extra.summary_thought && delta.extra.summary_thought.content) {
                    const thoughts = delta.extra.summary_thought.content;
                    if (thoughts.length > currentThoughtIndex) {
                      vStr = thoughts.slice(currentThoughtIndex).join('\n');
                      currentThoughtIndex = thoughts.length;
                      foundStr = true;
                    }
                  }
                } else if (delta.phase === 'answer') {
                  isThinkingChunk = false;
                  if (delta.content !== undefined) {
                    const newContent = delta.content || '';
                    vStr = getIncrementalDelta(answerBuffer, newContent);
                    if (vStr) {
                      answerBuffer += vStr;
                      foundStr = true;
                    }
                  }
                } else if (delta.content !== undefined) {
                  // Non-answer phase with content — log for diagnostics
                  devLog('chat.unexpected_phase_content', { requestId, phase: delta.phase, contentLen: (delta.content || '').length, contentSnippet: snippet(delta.content || '', 200) });
                }
              }

              if (foundStr && vStr !== '') {
                if (vStr === 'FINISHED') continue;
                if (isThinkingChunk) {
                  reasoningBuffer += vStr;
                } else {
                  const { text, toolCalls } = toolParser.feed(vStr);
                  if (text) lastFullContent += text;
                  for (const tc of toolCalls) {
                    toolCallsOut.push({
                      id: tc.id,
                      type: 'function',
                      function: {
                        name: tc.name,
                        arguments: JSON.stringify(tc.arguments)
                      }
                    });
                  }
                }
              }
            } catch (e) {
              // parse error, ignore partial chunk
            }
          }
        }

        const upstreamError = parseQwenErrorPayload(buffer);
        if (upstreamError) {
          devLog('chat.upstream.non_stream_error', { requestId, status: upstreamError.status, message: upstreamError.message, rawTail: snippet(buffer, 2000) });
          return c.json({ error: { message: upstreamError.message } }, upstreamError.status as any);
        }

        const { text: remainingText, toolCalls: remainingToolCalls } = toolParser.flush();
        if (remainingText) lastFullContent += remainingText;
        for (const tc of remainingToolCalls) {
          toolCallsOut.push({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments)
            }
          });
        }

        // If both content and tool_calls are empty, retry with fresh parent
        const isEmpty = !lastFullContent && toolCallsOut.length === 0 && !reasoningBuffer;
        if (isEmpty && attempt <= EMPTY_RETRIES) {
          // On the final retry attempt, fall back to qwen3.6-plus-no-thinking
          // which is more reliable for tool calls than the preview model
          const fallbackModel = (attempt === EMPTY_RETRIES && upstreamModel.includes('3.7'))
            ? 'qwen3.6-plus-no-thinking'
            : upstreamModel;
          devLog('chat.retry_empty_response', { requestId, attempt, maxAttempts: EMPTY_RETRIES + 1, fallbackModel });
          const retryResult = await createQwenStream(finalPrompt, fallbackModel.includes('3.6') ? false : isThinkingModel, fallbackModel, null, requestId);
          stream = retryResult.stream;
          uiSessionId = retryResult.uiSessionId;
          continue;
        }

        const usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          prompt_tokens_details: { cached_tokens: 0 }
        };
        const message: any = { role: 'assistant', content: toolCallsOut.length ? null : lastFullContent };
        if (reasoningBuffer) message.reasoning_content = reasoningBuffer;
        if (toolCallsOut.length) toolCallsOut.forEach((tc, idx) => tc.index = idx);
        if (toolCallsOut.length) message.tool_calls = toolCallsOut;

        devLog('chat.response.complete', {
          requestId,
          stream: false,
          contentChars: lastFullContent.length,
          reasoningChars: reasoningBuffer.length,
          toolCalls: toolCallsOut.map(tc => tc.function?.name),
          finishReason: toolCallsOut.length ? 'tool_calls' : 'stop'
        });

        return c.json({
          id: completionId,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: requestedModel,
          choices: [{
            index: 0,
            message,
            logprobs: null,
            finish_reason: toolCallsOut.length ? 'tool_calls' : 'stop'
          }],
          usage
        });
      } // end retry while
    }

    c.header('Content-Type', 'text/event-stream');
    c.header('Cache-Control', 'no-cache');
    c.header('Connection', 'keep-alive');

    return honoStream(c, async (streamWriter: any) => {
      const writeEvent = async (data: any) => {
        await streamWriter.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      const makeChoice = (delta: any, finishReason: string | null = null) => ({
        index: 0,
        delta,
        logprobs: null,
        finish_reason: finishReason
      });

      // Send initial chunk
      await writeEvent({
        id: completionId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [makeChoice({ role: 'assistant', content: '' })]
      });

      const reader = stream.getReader();
      const decoder = new TextDecoder();
      
      let inThinkingState = false;
      let thinkingFragments: Record<string, boolean> = {};
      let currentThoughtIndex = 0;
      let currentAppendPath = '';
      
      let reasoningBuffer = '';
      let lastFullContent = '';
      const toolParser = new StreamingToolParser();

      let buffer = '';
      let completionTokens = 0;
      let promptTokens = Math.ceil(finalPrompt.length / 3.5);

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data: ')) continue;
          
          const dataStr = trimmed.slice(6);
          if (dataStr === '[DONE]') {
            await streamWriter.write('data: [DONE]\n\n');
            continue;
          }

          try {
            const chunk = JSON.parse(dataStr);

            // Extract response_id for session tracking
            if (chunk['response.created'] && chunk['response.created'].response_id) {
              updateSessionParent(uiSessionId, chunk['response.created'].response_id);
            } else if (chunk.response_id) {
              updateSessionParent(uiSessionId, chunk.response_id);
            }

            if (chunk.usage) {
              if (chunk.usage.output_tokens) completionTokens = chunk.usage.output_tokens;
              if (chunk.usage.input_tokens) promptTokens = chunk.usage.input_tokens;
            }

            let vStr = '';
            let foundStr = false;
            let isThinkingChunk = false;

            if (chunk.choices && chunk.choices[0] && chunk.choices[0].delta) {
              const delta = chunk.choices[0].delta;
              
              if (delta.phase === 'thinking_summary') {
                isThinkingChunk = true;
                if (delta.extra && delta.extra.summary_thought && delta.extra.summary_thought.content) {
                  const thoughts = delta.extra.summary_thought.content;
                  if (thoughts.length > currentThoughtIndex) {
                    vStr = thoughts.slice(currentThoughtIndex).join('\n');
                    currentThoughtIndex = thoughts.length;
                    foundStr = true;
                  }
                }
              } else if (delta.phase === 'answer') {
                isThinkingChunk = false;
                if (delta.content !== undefined) {
                  const newContent = delta.content || '';
                  vStr = getIncrementalDelta(lastFullContent, newContent);
                  
                  if (vStr) {
                    lastFullContent += vStr;
                    foundStr = true;
                  }
                }
              }
            }

            if (foundStr && vStr !== '') {
              if (vStr === 'FINISHED') continue;

              if (isThinkingChunk) {
                inThinkingState = true;
                reasoningBuffer += vStr;
                await writeEvent({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(Date.now() / 1000),
                  model: body.model,
                  choices: [makeChoice({ reasoning_content: vStr })]
                });
              } else {
                inThinkingState = false;
                const { text, toolCalls } = toolParser.feed(vStr);

                if (text) {
                  await writeEvent({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: body.model,
                    choices: [makeChoice({ content: text })]
                  });
                }

                for (const tc of toolCalls) {
                  await writeEvent({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: body.model,
                    choices: [makeChoice({
                      tool_calls: [{
                        index: toolParser.getEmittedToolCallCount() - toolCalls.length + toolCalls.indexOf(tc),
                        id: tc.id,
                        type: 'function',
                        function: {
                          name: tc.name,
                          arguments: JSON.stringify(tc.arguments)
                        }
                      }]
                    })]
                  });
                }
              }
            }
          } catch (e) {
            // parse error, ignore partial chunk
          }
        }
      }

      const upstreamError = parseQwenErrorPayload(buffer);
      if (upstreamError) {
        devLog('chat.upstream.stream_error', { requestId, status: upstreamError.status, message: upstreamError.message, rawTail: snippet(buffer, 2000) });
        await writeEvent({
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [makeChoice({ content: upstreamError.message })]
        });
        await writeEvent({
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [makeChoice({}, 'stop')]
        });
        await streamWriter.write('data: [DONE]\n\n');
        return;
      }

      // Flush tool parser
      const { text: remainingText, toolCalls: remainingToolCalls } = toolParser.flush();
      if (remainingText) {
        await writeEvent({
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [makeChoice({ content: remainingText })]
        });
      }
      for (const tc of remainingToolCalls) {
        await writeEvent({
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [makeChoice({
            tool_calls: [{
              index: toolParser.getEmittedToolCallCount() - remainingToolCalls.length + remainingToolCalls.indexOf(tc),
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments)
              }
            }]
          })]
        });
      }
  
      // Send finish reason
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        prompt_tokens_details: { cached_tokens: 0 }
      };
  
      const finalFinishReason = toolParser.getEmittedToolCallCount() > 0 ? 'tool_calls' : 'stop';
      devLog('chat.response.complete', {
        requestId,
        stream: true,
        contentChars: lastFullContent.length,
        reasoningChars: reasoningBuffer.length,
        emittedToolCallCount: toolParser.getEmittedToolCallCount(),
        finishReason: finalFinishReason
      });
  
      await writeEvent({
        id: completionId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [makeChoice({}, finalFinishReason)],
        usage: usage
      });
      await streamWriter.write('data: [DONE]\n\n');

    });
  } catch (err: any) {
    console.error('Error in chatCompletions:', err);
    devLog('chat.request.exception', { requestId, message: err?.message || String(err), stack: err?.stack || '' });
    return c.json({ error: { message: err.message } }, 500);
  }
}
