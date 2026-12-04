function redactUrl(match: string, scheme: string, authority: string, rest: string): string {
  const at = authority.lastIndexOf("@");
  const host = at >= 0 ? `[redacted]@${authority.slice(at + 1)}` : authority;
  const queryAt = rest.search(/[?#]/);
  const tail = queryAt >= 0 ? `${rest.slice(0, queryAt)}?[redacted]` : rest;
  if (at < 0 && queryAt < 0) return match;
  return `${scheme}${host}${tail}`;
}

export function redact(text: string, secrets: readonly string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    output = output.split(secret).join("[redacted]");
  }
  output = output.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s?#]*)([^\s]*)/gi, redactUrl);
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
