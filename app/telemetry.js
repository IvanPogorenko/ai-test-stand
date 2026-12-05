import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { appendJson, now } from '../shared/files.js';
import { join } from 'node:path';

export function instrumentation(dir, enabled = true, runId = 'local') {
  const records = [];
  if (!enabled) return { phase: (_name, execute) => execute(), close: async () => {} };
  const exporter = {
    export(spans, callback) {
      records.push(...spans.map((span) => ({
        name: span.name, traceId: span.spanContext().traceId, spanId: span.spanContext().spanId,
        parentSpanId: span.parentSpanContext?.spanId ?? null,
        startTime: span.startTime, duration: span.duration,
        attributes: span.attributes, status: span.status,
      })));
      callback({ code: 0 });
    },
    shutdown: async () => {},
  };
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const tracer = provider.getTracer('web-generation-stand');
  const root = tracer.startSpan('run', { attributes: { 'stand.run_id': runId } });
  const context = trace.setSpan(ROOT_CONTEXT, root);
  return {
    async phase(name, execute) {
      const span = tracer.startSpan(name, {
        attributes: { 'stand.run_id': runId },
      }, context);
      try {
        const outcome = await execute();
        span.setAttribute('stand.status', outcome?.status ?? 'passed');
        span.setStatus({ code: ['failed', 'timeout', 'unavailable'].includes(outcome?.status) ? 2 : 1 });
        return outcome;
      } catch (error) {
        span.setStatus({ code: 2, message: error.message });
        throw error;
      } finally {
        span.end();
      }
    },
    async close() {
      root.end();
      await provider.shutdown();
      if (dir) for (const record of records) await appendJson(join(dir, 'trace.jsonl'), { ...record, recordedAt: now() });
    },
  };
}
