export function redact(text: string, secrets: readonly string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    output = output.split(secret).join("[redacted]");
  }
  return output.replace(/Authorization:\s*Bearer\s+\S+/gi, "Authorization: Bearer [redacted]");
}

export type Logger = {
  log(line: string): void;
};

export function createLogger(
  secrets: readonly string[],
  write: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  },
): Logger {
  return {
    log(line: string) {
      write(redact(line, secrets));
    },
  };
}
