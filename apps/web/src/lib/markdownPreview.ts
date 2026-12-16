import type { MarkdownBlock } from "../../../../packages/protocol/markdown.ts";
import { createOffThreadQueue, type OffThreadJob, type WorkerLike } from "./offThread.ts";

export type PreviewFormat = "markdown" | "asciidoc";
export type PreviewRequest = string | { text: string; format: PreviewFormat };

/**
 * How long a worker may take to parse a file for its Preview. Ordinary Markdown or AsciiDoc of a
 * quarter megabyte parses in a few milliseconds; past this the file opens as its source and says why.
 */
export const PREVIEW_BUDGET_MS = 2_000;

const queue = createOffThreadQueue<PreviewRequest, MarkdownBlock[]>(
  () => new Worker(new URL("./markdownPreview.worker.ts", import.meta.url), { type: "module" }) as WorkerLike,
  PREVIEW_BUDGET_MS,
);

let last: { text: string; format: PreviewFormat; blocks: MarkdownBlock[] | null } | null = null;

export function knownPreview(text: string, format: PreviewFormat = "markdown"): MarkdownBlock[] | null | undefined {
  return last !== null && last.format === format && last.text === text ? last.blocks : undefined;
}

export function parsePreviewOffThread(text: string, format: PreviewFormat = "markdown"): OffThreadJob<MarkdownBlock[]> {
  const job = queue(format === "markdown" ? text : { text, format });
  let dropped = false;
  return {
    cancel: () => {
      if (job.cancel()) dropped = true;
      return dropped;
    },
    promise: job.promise.then((blocks) => {
      if (!dropped) last = { text, format, blocks };
      return blocks;
    }),
  };
}
