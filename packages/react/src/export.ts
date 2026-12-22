/**
 * @iplex/aicut-react/export — render a project to MP4 in the browser.
 * Separate entry so hosts that export on a server don't bundle the
 * encoder / muxer code.
 */
export {
  canExportProject,
  exportProject,
  type ExportOptions,
  type ExportResult,
} from "@iplex/aicut-core/export";
