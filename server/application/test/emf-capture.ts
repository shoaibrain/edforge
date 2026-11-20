/** Collects the EMF metric lines a test writes to stdout (CORE-10.B03). */
export interface EmfCapture {
  lines(): Array<Record<string, unknown>>;
  /** The lines that publish `metric`. */
  of(metric: string): Array<Record<string, unknown>>;
  restore(): void;
}

export function captureEmf(): EmfCapture {
  const lines: Array<Record<string, unknown>> = [];
  const spy = jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    for (const raw of String(chunk).split('\n')) {
      if (!raw.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed._aws) lines.push(parsed);
      } catch {
        // not an EMF line
      }
    }
    return true;
  }) as never);
  const names = (line: Record<string, unknown>) =>
    ((line._aws as { CloudWatchMetrics: Array<{ Metrics: Array<{ Name: string }> }> }).CloudWatchMetrics ?? []).flatMap((m) => m.Metrics.map((x) => x.Name));
  return {
    lines: () => lines,
    of: (metric) => lines.filter((l) => names(l).includes(metric)),
    restore: () => spy.mockRestore(),
  };
}
