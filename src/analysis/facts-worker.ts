import { checkFile } from "./check-file";

interface FactsWorkerRequest {
  id: number;
  file: string;
  content: string;
  knownFingerprint?: string;
}

self.onmessage = (event: MessageEvent<FactsWorkerRequest>) => {
  const { id, file, content } = event.data;
  try {
    const version = fingerprint(content);
    const result = version === event.data.knownFingerprint ? null : { fingerprint: version, ...checkFile(file, content) };
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};

function fingerprint(content: string): string {
  let first = 0x811c9dc5, second = 0x9e3779b9;
  for (let index = 0; index < content.length; index++) {
    const code = content.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${content.length}:${first >>> 0}:${second >>> 0}`;
}
