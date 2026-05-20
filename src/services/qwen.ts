/*
 * File: qwen.ts
 * Project: qwenproxy
 * Author: Pedro Farias
 * Created: 2026-05-12
 */

import { getQwenHeaders, getBasicHeaders } from './playwright.ts';
import { v4 as uuidv4 } from 'uuid';
import { devLog, hashText, snippet } from '../utils/logger.ts';

const sessionStates: Record<string, string | null> = (globalThis as any)._sessionStates || {};
(globalThis as any)._sessionStates = sessionStates;

const upstreamChatLockState: { tail: Promise<void> } = (globalThis as any)._upstreamChatLockState || { tail: Promise.resolve() };
(globalThis as any)._upstreamChatLockState = upstreamChatLockState;

async function acquireUpstreamChatLock(requestId: string): Promise<() => void> {
  let releaseCurrent!: () => void;
  const current = new Promise<void>(resolve => {
    releaseCurrent = resolve;
  });
  const previous = upstreamChatLockState.tail;
  upstreamChatLockState.tail = previous.catch(() => {}).then(() => current);
  const waitStart = Date.now();
  devLog('upstream.lock.wait', { requestId });
  await previous.catch(() => {});
  devLog('upstream.lock.acquired', { requestId, waitedMs: Date.now() - waitStart });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    devLog('upstream.lock.released', { requestId });
    releaseCurrent();
  };
}

function releaseWhenStreamFinishes(stream: ReadableStream, release: () => void): ReadableStream {
  const reader = stream.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason).catch(() => {});
    }
  });
}

export function updateSessionParent(sessionId: string, parentId: string | null) {
  if (sessionId) {
    sessionStates[sessionId] = parentId;
  }
}

export interface QwenMessage {
  fid: string;
  parentId: string | null;
  childrenIds: string[];
  role: 'user' | 'assistant';
  content: string;
  user_action: string;
  files: any[];
  timestamp: number;
  models: string[];
  chat_type: string;
  feature_config: {
    thinking_enabled: boolean;
    output_schema: string;
    research_mode: string;
    auto_thinking: boolean;
    thinking_mode: string;
    thinking_format: string;
    auto_search: boolean;
  };
  extra: {
    meta: {
      subChatType: string;
    };
  };
  sub_chat_type: string;
  parent_id: string | null;
}

export interface QwenPayload {
  stream: boolean;
  version: string;
  incremental_output: boolean;
  chat_id: string | null;
  chat_mode: string;
  model: string;
  parent_id: string | null;
  messages: QwenMessage[];
  timestamp: number;
}

let cachedModels: any[] | null = null;
let lastModelsFetch = 0;

const COMMERCIAL_MODEL_ALIASES: Record<string, string> = {
  'qwen3.7-plus-preview': 'qwen-latest-series-invite-beta-v16',
  'qwen3.7-max-preview': 'qwen-latest-series-invite-beta-v24',
};

export function resolveQwenModelId(modelId: string): string {
  const noThinkingSuffix = '-no-thinking';
  const hasNoThinkingSuffix = modelId.endsWith(noThinkingSuffix);
  const baseModelId = hasNoThinkingSuffix ? modelId.slice(0, -noThinkingSuffix.length) : modelId;
  const resolvedBaseModelId = COMMERCIAL_MODEL_ALIASES[baseModelId.toLowerCase()] || baseModelId;
  return resolvedBaseModelId;
}

export async function disableNativeTools(): Promise<void> {
  const { headers } = await getQwenHeaders();
  
  const payload = {
    tools_enabled: {
      web_extractor: false,
      web_search_image: false,
      web_search: false,
      image_gen_tool: false,
      code_interpreter: false,
      history_retriever: false,
      image_edit_tool: false,
      bio: false,
      image_zoom_in_tool: false
    }
  };

  console.log('[Qwen] Disabling native tools...');
  const response = await fetch('https://chat.qwen.ai/api/v2/users/user/settings/update', {
    method: 'POST',
    headers: {
      'accept': 'application/json, text/plain, */*',
      'accept-language': 'pt-BR,pt;q=0.9',
      'content-type': 'application/json',
      'cookie': headers['cookie'],
      'origin': 'https://chat.qwen.ai',
      'referer': 'https://chat.qwen.ai/',
      'user-agent': headers['user-agent'],
      'x-request-id': uuidv4(),
      'bx-ua': headers['bx-ua'],
      'bx-umidtoken': headers['bx-umidtoken'],
      'bx-v': headers['bx-v']
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const text = await response.text();
    console.error(`[Qwen] Failed to disable native tools: ${response.status} - ${text}`);
  } else {
    console.log('[Qwen] Native tools disabled successfully.');
  }
}

export async function fetchQwenModels(): Promise<any[]> {
  const now = Date.now();
  if (cachedModels && (now - lastModelsFetch < 3600000)) { // 1 hour cache
    return cachedModels;
  }

  const { cookie, userAgent, bxV } = await getBasicHeaders();
  
  const response = await fetch('https://chat.qwen.ai/api/models', {
    headers: {
      'accept': 'application/json, text/plain, */*',
      'accept-language': 'pt-BR,pt;q=0.9',
      'cookie': cookie,
      'referer': 'https://chat.qwen.ai/',
      'user-agent': userAgent,
      'x-request-id': uuidv4(),
      'bx-v': bxV,
      'timezone': new Date().toString(),
      'source': 'web'
    }
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch models from Qwen: ${response.status} ${response.statusText}`);
  }

  const json = await response.json();
  if (json.data && Array.isArray(json.data)) {
    const models = json.data.map((m: any) => ({
      id: m.id,
      object: 'model',
      created: m.info?.created_at || Math.floor(Date.now() / 1000),
      owned_by: m.owned_by || 'qwen'
    }));

    const existingModelIds = new Set(models.map((m: any) => m.id));
    for (const [commercialId, upstreamId] of Object.entries(COMMERCIAL_MODEL_ALIASES)) {
      if (existingModelIds.has(upstreamId) && !existingModelIds.has(commercialId)) {
        const upstreamModel = models.find((m: any) => m.id === upstreamId);
        models.push({
          ...upstreamModel,
          id: commercialId,
        });
        existingModelIds.add(commercialId);
      }
    }

    const hiddenUpstreamModelIds = new Set(Object.values(COMMERCIAL_MODEL_ALIASES));
    const publicModels = models.filter((m: any) => !hiddenUpstreamModelIds.has(m.id));

    // Add -no-thinking versions for public models
    const extendedModels = [...publicModels];
    for (const m of publicModels) {
      extendedModels.push({
        ...m,
        id: `${m.id}-no-thinking`
      });
    }

    cachedModels = extendedModels;
    lastModelsFetch = now;
    return extendedModels;
  }

  return [];
}

export async function createQwenStream(
  prompt: string, 
  enableThinking: boolean, 
  modelId: string,
  forcedParentId?: string | null,
  requestId: string = uuidv4()
): Promise<{ stream: ReadableStream, headers: Record<string, string>, uiSessionId: string }> {
  const releaseLock = await acquireUpstreamChatLock(requestId);

  try {
  const { headers, chatSessionId, parentMessageId } = await getQwenHeaders(forcedParentId === null);

  let actualParentId: string | null = parentMessageId;
  
  if (forcedParentId !== undefined) {
    actualParentId = forcedParentId;
  } else if (chatSessionId && sessionStates[chatSessionId] !== undefined) {
    actualParentId = sessionStates[chatSessionId];
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const fid = uuidv4();
  const model = resolveQwenModelId(modelId);

  const payload: QwenPayload = {
    stream: true,
    version: '2.1',
    incremental_output: true,
    chat_id: chatSessionId || null,
    chat_mode: 'normal',
    model: model,
    parent_id: actualParentId,
    messages: [
      {
        fid: fid,
        parentId: actualParentId,
        childrenIds: [],
        role: 'user',
        content: prompt,
        user_action: 'chat',
        files: [],
        timestamp: timestamp,
        models: [model],
        chat_type: 't2t',
        feature_config: {
          thinking_enabled: enableThinking,
          output_schema: 'phase',
          research_mode: 'normal',
          auto_thinking: false,
          thinking_mode: 'Thinking',
          thinking_format: 'summary',
          auto_search: true
        },
        extra: {
          meta: {
            subChatType: 't2t'
          }
        },
        sub_chat_type: 't2t',
        parent_id: actualParentId
      }
    ],
    timestamp: timestamp + 1
  };

  const url = chatSessionId 
    ? `https://chat.qwen.ai/api/v2/chat/completions?chat_id=${chatSessionId}`
    : 'https://chat.qwen.ai/api/v2/chat/completions';

  devLog('upstream.request', {
    requestId,
    url: chatSessionId ? 'https://chat.qwen.ai/api/v2/chat/completions?chat_id=[redacted]' : url,
    model,
    enableThinking,
    chatSessionId: chatSessionId ? '[present]' : '[new]',
    parentId: actualParentId ? '[present]' : null,
    forcedParentId: forcedParentId === undefined ? '[undefined]' : forcedParentId,
    promptChars: prompt.length,
    promptHash: hashText(prompt),
    promptSnippet: snippet(prompt, 1200)
  });

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'accept-language': 'pt-BR,pt;q=0.9',
      'content-type': 'application/json',
      'cookie': headers['cookie'],
      'origin': 'https://chat.qwen.ai',
      'referer': chatSessionId ? `https://chat.qwen.ai/c/${chatSessionId}` : 'https://chat.qwen.ai/',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      'timezone': new Date().toString().split(' (')[0], // Match closer to browser format
      'user-agent': headers['user-agent'],
      'x-accel-buffering': 'no',
      'x-request-id': uuidv4(),
      'bx-ua': headers['bx-ua'],
      'bx-umidtoken': headers['bx-umidtoken'],
      'bx-v': headers['bx-v']
    },
    body: JSON.stringify(payload)
  });

  devLog('upstream.response.headers', {
    requestId,
    status: response.status,
    statusText: response.statusText,
    contentType: response.headers.get('content-type') || '',
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => '');
    devLog('upstream.response.error_body', {
      requestId,
      status: response.status,
      statusText: response.statusText,
      body: snippet(errText, 2000)
    });
    releaseLock();
    throw new Error(`Failed to fetch from Qwen: ${response.status} ${response.statusText} - ${errText}`);
  }

  return { stream: releaseWhenStreamFinishes(response.body, releaseLock), headers, uiSessionId: chatSessionId };
  } catch (err: any) {
    devLog('upstream.request.exception', { requestId, message: err?.message || String(err), stack: err?.stack || '' });
    releaseLock();
    throw err;
  }
}