// Parses a Markdown or AsciiDoc file for the viewer's Preview off the page
// (apps/web/src/lib/markdownPreview.ts): an input the parser handles slowly stalls this worker,
// which is ended past its budget, never the tab.
import type { MarkdownBlock } from "../../../../packages/protocol/markdown.ts";
import { previewAsciidocBlocks } from "./asciidocPreview.ts";
import { previewBlocks } from "./markdownCommonmark.ts";
import type { PreviewRequest } from "./markdownPreview.ts";
import { serveOffThread } from "./offThread.ts";

serveOffThread<PreviewRequest, MarkdownBlock[] | null>((req) => {
  if (typeof req === "string") return { result: previewBlocks(req) };
  return { result: req.format === "asciidoc" ? previewAsciidocBlocks(req.text) : previewBlocks(req.text) };
});
