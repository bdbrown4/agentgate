/**
 * Minimal dependency-free metrics registry for the production reference.
 * Prometheus text exposition format, counters and latency histograms.
 */

export interface MetricLabelSet {
  [name: string]: string;
}

interface CounterEntry {
  help: string;
  labels: MetricLabelSet;
  value: number;
}

interface HistogramEntry {
  help: string;
  labels: MetricLabelSet;
  buckets: number[];
  counts: number[];
  sum: number;
  count: number;
}

export interface MetricRegistry {
  counters: Map<string, CounterEntry>;
  histograms: Map<string, HistogramEntry>;
}

export const LATENCY_BUCKETS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];

export function createMetrics(): MetricRegistry {
  return { counters: new Map(), histograms: new Map() };
}

function seriesKey(name: string, labels: MetricLabelSet): string {
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`);
  return `${name}|${parts.join(',')}`;
}

export function count(
  metrics: MetricRegistry,
  name: string,
  help: string,
  labels: MetricLabelSet = {},
  value = 1,
): void {
  const key = seriesKey(name, labels);
  const existing = metrics.counters.get(key);
  if (existing) existing.value += value;
  else metrics.counters.set(key, { help, labels: { ...labels }, value });
}

export function setGauge(
  metrics: MetricRegistry,
  name: string,
  help: string,
  value: number,
  labels: MetricLabelSet = {},
): void {
  metrics.counters.set(seriesKey(name, labels), { help, labels: { ...labels }, value });
}

export function observe(
  metrics: MetricRegistry,
  name: string,
  help: string,
  value: number,
  labels: MetricLabelSet = {},
  buckets: number[] = LATENCY_BUCKETS,
): void {
  const key = seriesKey(name, labels);
  let entry = metrics.histograms.get(key);
  if (!entry) {
    entry = {
      help,
      labels: { ...labels },
      buckets,
      counts: buckets.map(() => 0),
      sum: 0,
      count: 0,
    };
    metrics.histograms.set(key, entry);
  }
  entry.count += 1;
  entry.sum += value;
  for (let index = 0; index < entry.buckets.length; index += 1) {
    if (value <= entry.buckets[index]!) entry.counts[index]! += 1;
  }
}

export function counterValue(
  metrics: MetricRegistry,
  name: string,
  labels: MetricLabelSet = {},
): number {
  return metrics.counters.get(seriesKey(name, labels))?.value ?? 0;
}

export function histogramStats(
  metrics: MetricRegistry,
  name: string,
  labels: MetricLabelSet = {},
): { count: number; sum: number } {
  const entry = metrics.histograms.get(seriesKey(name, labels));
  return { count: entry?.count ?? 0, sum: entry?.sum ?? 0 };
}

function formatLabels(labels: MetricLabelSet, extra?: MetricLabelSet): string {
  const merged = { ...labels, ...extra };
  const keys = Object.keys(merged);
  if (keys.length === 0) return '';
  return `{${keys.map((key) => `${key}="${merged[key]!.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`).join(',')}}`;
}

export function renderMetrics(metrics: MetricRegistry): string {
  const lines: string[] = [];
  let lastHelp = '';
  let lastName = '';
  for (const [key, entry] of metrics.counters) {
    const name = key.slice(0, key.indexOf('|'));
    if (name !== lastName || entry.help !== lastHelp) {
      if (name !== lastName) lines.push(`# TYPE ${name} counter`);
      lines.push(`# HELP ${name} ${entry.help}`);
    }
    lastName = name;
    lastHelp = entry.help;
    lines.push(`${name}${formatLabels(entry.labels)} ${entry.value}`);
  }
  for (const [key, entry] of metrics.histograms) {
    const name = key.slice(0, key.indexOf('|'));
    lines.push(`# TYPE ${name} histogram`);
    lines.push(`# HELP ${name} ${entry.help}`);
    for (let index = 0; index < entry.buckets.length; index += 1) {
      lines.push(
        `${name}_bucket${formatLabels(entry.labels, { le: String(entry.buckets[index]) })} ${entry.counts[index]}`,
      );
    }
    lines.push(`${name}_bucket${formatLabels(entry.labels, { le: '+Inf' })} ${entry.count}`);
    lines.push(`${name}_sum${formatLabels(entry.labels)} ${entry.sum}`);
    lines.push(`${name}_count${formatLabels(entry.labels)} ${entry.count}`);
  }
  return `${lines.join('\n')}\n`;
}
