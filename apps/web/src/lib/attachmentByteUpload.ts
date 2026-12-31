import { translatableError } from "@t3tools/client-runtime/errors";
import { attachmentUploadAdvice } from "@t3tools/client-runtime/state/attachment-uploads";
import { msg } from "gt-react";

const UPLOAD_STALL_TIMEOUT_MS = 5 * 60_000;

export function uploadBytes(input: {
  readonly url: string;
  readonly file: File;
  readonly mimeType: string;
  readonly signal: AbortSignal;
  readonly onProgress: (progress: number) => void;
  readonly onTransportFailure?: () => void;
}): Promise<void> {
  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  const done = new Promise<void>((resolve, reject) => {
    if (input.signal.aborted) {
      reject(translatableError(msg("Upload cancelled")));
      return;
    }
    xhr.open("POST", input.url, true);
    xhr.timeout = UPLOAD_STALL_TIMEOUT_MS;
    xhr.setRequestHeader("Content-Type", input.mimeType);
    const startedAt = performance.now();
    xhr.upload.addEventListener("progress", (event) => {
      // `timeout` counts from the start of the request. Moving it forward with each progress
      // event lets a large file take as long as it needs and still ends one that stops moving.
      xhr.timeout = Math.ceil(performance.now() - startedAt) + UPLOAD_STALL_TIMEOUT_MS;
      if (event.lengthComputable && event.total > 0) {
        input.onProgress(event.loaded / event.total);
      }
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(
          translatableError(
            attachmentUploadAdvice(xhr.status) ?? msg`Upload rejected (${{ status: xhr.status }})`,
          ),
        );
      }
    });
    xhr.addEventListener("error", () => {
      input.onTransportFailure?.();
      reject(translatableError(msg("Check the connection and try again.")));
    });
    xhr.addEventListener("timeout", () => {
      input.onTransportFailure?.();
      reject(translatableError(msg("Upload timed out")));
    });
    xhr.addEventListener("abort", () => reject(translatableError(msg("Upload cancelled"))));
    input.signal.addEventListener("abort", abort, { once: true });
    xhr.send(input.file);
  });
  return done.finally(() => input.signal.removeEventListener("abort", abort));
}
