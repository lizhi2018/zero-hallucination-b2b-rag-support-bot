import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const upstream = process.env.N8N_CHAT_URL ?? 'http://n8n-n8n-1:5678/webhook/industrial-rag-chat';
const modelName = value => typeof value === 'string' && /^[a-z0-9][a-z0-9 ._-]{0,79}$/i.test(value) ? value : '';
const topics = {
  'sensing distance': /\b(?:sensing|detection) (?:distance|range)\b|\bhow far\b/i,
  'power rating': /\b(?:power rating|rated power)\b/i,
  'supply voltage': /\b(?:supply|input|mains) (?:voltage|range)\b/i,
  'fault code': /\b(?:fault|error) code\b/i,
};
const exactModel = /\b(?:E3Z-[A-Z]\d{2}[A-Z0-9-]*|ATV320(?:[A-Z0-9]{6}| +(?:N4|M3C|S6C))|ACS355(?:-[A-Z0-9-]+)?)\b/i;
const familyMention = /\b(?:omron|schneider|abb|e3z|atv320|acs355)\b/i;
const topicOf = question => Object.keys(topics).find(topic => topics[topic].test(question)) ?? '';

export function resolveQuestion(question, context) {
  const model = modelName(context?.model);
  const pendingCode = context?.pendingFaultCode;
  const suppliedModel = standaloneModel(question);
  if (suppliedModel && typeof pendingCode === 'string' && /^\d{4}$/.test(pendingCode)) {
    return 'What does fault code ' + pendingCode + ' mean on ' + suppliedModel + '?';
  }
  const topic = Object.hasOwn(topics, context?.topic) ? context.topic : '';
  const fragment = question.match(/^(?:and\s+|what about\s+|how about\s+)?([a-z0-9-]+(?: +[a-z0-9-]+)*)[?.!]*$/i)?.[1];
  if (topic && fragment) {
    const exact = fragment.match(exactModel)?.[0];
    const isSuffix = /^E3Z-/i.test(model) && /^[A-Z]\d{2}[A-Z0-9-]*$/i.test(fragment);
    const target = isSuffix ? 'E3Z-' + fragment : exact === fragment ? fragment : '';
    if (target && topic !== 'fault code') return 'What is the ' + topic + ' of the ' + target + '?';
    if (topic === 'fault code' && model && /^\d{4}$/.test(fragment)) return 'What does fault code ' + fragment + ' mean on the ' + model + '?';
  }
  if (model && !familyMention.test(question) && !exactModel.test(question) &&
      /\b(?:it|its|this (?:device|model|drive|sensor)|that (?:device|model|drive|sensor))\b/i.test(question)) {
    return question.replace(/\bits\b/gi, model + "'s")
      .replace(/\b(?:it|(?:this|that) (?:device|model|drive|sensor))\b/gi, model).slice(0, 1000);
  }
  return question;
}

function nextContext(question, result) {
  const source = result.sources[0];
  const fromAnswer = result.answer.match(/^(E3Z-[A-Z0-9-]+|ATV320(?:[A-Z0-9]{6}| +(?:N4|M3C|S6C)))\s/i)?.[1];
  return { model: modelName(source?.model) || modelName(fromAnswer), topic: topicOf(question) };
}

export function standaloneModel(question) {
  const subject = question.replace(/[?.!]+$/, '').trim();
  const model = subject.replace(/^(?:ABB|OMRON|Schneider(?: Electric)?)\s+/i, '');
  return model.match(exactModel)?.[0] === model ? subject : '';
}

export function normalizeFaultQuestion(question) {
  const shorthand = question.match(/^(fault code \d{4} mean on [^?!.]+)[?]?$/i)?.[1];
  return shorthand ? 'What does ' + shorthand.trim() + '?' : question;
}

export function normalizeQuestionStart(question) {
  return question.replace(/^(what|which|who|when|where|why|how)\b/i,
    word => word[0].toUpperCase() + word.slice(1).toLowerCase());
}

export function faultCodeWithoutModel(question) {
  return question.match(/^(?:what does\s+)?(?:fault|error)\s+code\s+(\d{4})(?:\s+mean(?:\s+on\s+(?:this|that|the)\s+(?:drive|device|model|sensor))?)?[?.!]*$/i)?.[1] ?? '';
}

function emit(response, event, data) {
  return response.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

async function handle(request, response) {
  if (request.method !== 'POST' || request.url !== '/api/chat-stream') { response.writeHead(404).end(); return; }
  const disconnected = new AbortController();
  response.on('close', () => disconnected.abort());
  let body;
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 8192) { response.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { response.writeHead(400).end(); return; }
  const question = typeof body?.question === 'string' ? body.question.trim() : '';
  if (!question || question.length > 1000) { response.writeHead(400).end(); return; }
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no',
  });
  response.flushHeaders();
  emit(response, 'status', { state: 'searching' });
  try {
    const resolved = normalizeQuestionStart(normalizeFaultQuestion(resolveQuestion(question, body.context)));
    const subject = standaloneModel(resolved);
    const pendingFaultCode = faultCodeWithoutModel(resolved);
    let result;
    if (pendingFaultCode) {
      result = { answer: 'Which equipment model shows fault code ' + pendingFaultCode + '? Please enter the manufacturer and model number.', sources: [] };
    } else if (/^(?:this|that|the)\s+(?:device|equipment|model|drive|sensor)[?.!]*$/i.test(resolved)) {
      result = { answer: 'What’s the exact model number? Please include the manufacturer if you know it.', sources: [] };
    } else if (subject) {
      result = { answer: 'What would you like to know about the ' + subject + '? For example, ask about a fault code, a specification, or installation.', sources: [] };
    } else {
      const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(40000)]);
      const upstreamResponse = await fetch(upstream, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: resolved }), signal,
      });
      if (!upstreamResponse.ok) throw new Error('upstream request failed');
      result = await upstreamResponse.json();
    }
    if (typeof result.answer !== 'string' || !Array.isArray(result.sources)) throw new Error('invalid upstream answer');
    const chars = Array.from(result.answer);
    for (let index = 0; index < chars.length; index += 18) {
      if (!emit(response, 'delta', { text: chars.slice(index, index + 18).join('') })) {
        await once(response, 'drain', { signal: disconnected.signal });
      }
      if (index + 18 < chars.length) await delay(24, undefined, { signal: disconnected.signal });
    }
    emit(response, 'done', {
      sources: result.sources,
      context: pendingFaultCode ? { pendingFaultCode }
        : subject ? { model: subject, topic: '' } : nextContext(resolved, result),
      handoff: result.sources.length === 0 && /\b(?:contact support|no single verified specification)\b/i.test(result.answer),
    });
  } catch {
    if (!disconnected.signal.aborted) emit(response, 'error', { message: 'Unable to search the manuals right now. Please try again.' });
  } finally {
    response.end();
  }
}

if (process.env.CHAT_STREAM_PORT) createServer(handle).listen(Number(process.env.CHAT_STREAM_PORT), '0.0.0.0');
