import { VercelRequest, VercelResponse } from '@vercel/node';
import { aiErrorMessage, askAi, getOpenAI, strictSchema } from './lib/ai.js';
import { getAuthUid } from './lib/auth.js';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface RequestBody {
  messages: ChatMessage[];
  jsonMode?: boolean;
}

// A follow-up suggestion is a few sentences. The cap is set here, not by the
// caller, so one request can't run up a large bill.
const MAX_ANSWER_TOKENS = 1000;

// The app only asks for JSON when it wants a follow-up suggestion
// (generateFollowUpSuggestion in src/utils/openai.ts).
const FOLLOW_UP_SCHEMA = strictSchema({
  type: 'object',
  properties: {
    suggestedDate: { type: 'string', description: 'YYYY-MM-DD' },
    suggestedMethod: { type: 'string', enum: ['email', 'call', 'meeting', 'text'] },
    message: { type: 'string' },
    priority: { type: 'string', enum: ['low', 'medium', 'high'] },
    reason: { type: 'string' },
  },
  required: ['suggestedDate', 'suggestedMethod', 'message', 'priority', 'reason'],
});

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const uid = await getAuthUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });

  const openai = getOpenAI();
  if (!openai) return res.status(500).json({ error: 'OpenAI API key is not configured' });

  const { messages, jsonMode } = (req.body || {}) as RequestBody;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Messages array is required and must not be empty' });
  }

  try {
    // No thinking first: saving a visit waits at most 5 seconds for this.
    const response = await askAi(openai, {
      messages,
      max_completion_tokens: MAX_ANSWER_TOKENS,
      reasoning_effort: 'none',
      response_format: jsonMode
        ? { type: 'json_schema', json_schema: { name: 'follow_up', strict: true, schema: FOLLOW_UP_SCHEMA } }
        : undefined,
    });

    return res.status(200).json({
      content: response.choices[0]?.message?.content || '',
      usage: response.usage,
    });
  } catch (err) {
    console.error('chat-completion error:', err);
    return res.status(500).json({ error: aiErrorMessage(err) });
  }
}
