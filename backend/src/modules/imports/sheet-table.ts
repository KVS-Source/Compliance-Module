import type { CellValue, WorkbookSheet } from "./xlsx/workbook-reader.js";
import { normaliseHeader, normaliseText } from "./normalise.js";

/**
 * A workbook sheet viewed as a header-addressed table.
 *
 * The client workbooks put a title banner, a description and often a summary
 * band above the real header row, so the header row is declared per sheet in
 * `sheet-plan.ts` rather than guessed.
 */

export interface SheetRow {
  /** 1-based worksheet row number, used verbatim in error reporting. */
  readonly rowNumber: number;
  /** Reads a cell by normalised header; `undefined` when the column is absent. */
  cell(header: string): CellValue;
  /** All non-empty values keyed by their original header label. */
  readonly labelled: Readonly<Record<string, string>>;
  /** True when every cell in the row is blank. */
  readonly isEmpty: boolean;
  /**
   * True when the row sits below a blank row inside the table and was kept
   * only because its key looks like the table's own record codes. Such rows
   * are imported but flagged for review (review finding F06).
   */
  readonly afterGap: boolean;
}

/** A populated row the reader did not treat as a record, with the reason. */
export interface IgnoredRow {
  readonly rowNumber: number;
  readonly reason: string;
}

/**
 * The "shape" of a record code: letters become `A`, digit runs become `9`,
 * punctuation stays. `GAP-001` and `GAP-117` share `A-9`; a heat-map label or
 * an agenda heading does not.
 */
export const keyShape = (value: string) =>
  value.replace(/[A-Za-z]+/g, "A").replace(/\d+/g, "9").replace(/\s+/g, " ");

export class SheetTable {
  private constructor(
    readonly sheetName: string,
    private readonly headerIndex: ReadonlyMap<string, number>,
    private readonly headerLabels: readonly string[],
    readonly rows: readonly SheetRow[],
    /** Populated rows below a blank row that were not read as records. */
    readonly ignoredRows: readonly IgnoredRow[],
  ) {}

  /**
   * Reads the table under `headerRow`.
   *
   * Every register in these workbooks separates its data table from the
   * appendix below it — heat maps, agenda helpers, KPI snapshots — with a
   * blank row. Reading stopped at the first blank row, which silently hid any
   * record typed below an accidental blank line (review finding F06). The
   * reader now keeps going: a row below a blank is a record only when its
   * `keyHeader` cell contains a digit and has the same shape as a key in the
   * main block, so `GAP-006` after a blank is still a gap while a heat map is
   * not. Everything else below a blank is returned in `ignoredRows` with a
   * reason, so nothing disappears without a trace. Blank rows directly under
   * the header are skipped rather than ending the table.
   */
  static from(
    sheet: WorkbookSheet,
    headerRow: number,
    options: { readonly keyHeader?: string } = {},
  ) {
    const header = sheet.rows[headerRow - 1] ?? [];
    const headerIndex = new Map<string, number>();
    const headerLabels: string[] = [];
    header.forEach((value, column) => {
      const label = normaliseText(value);
      const key = normaliseHeader(value);
      headerLabels[column] = label ?? "";
      // First occurrence wins: some sheets repeat a decorative column.
      if (key !== "" && !headerIndex.has(key)) headerIndex.set(key, column);
    });

    const keyColumn =
      options.keyHeader !== undefined && options.keyHeader !== ""
        ? headerIndex.get(options.keyHeader)
        : undefined;
    const keyLabel =
      keyColumn !== undefined ? headerLabels[keyColumn] || "key" : "key";
    const mainShapes = new Set<string>();
    const rows: SheetRow[] = [];
    const ignoredRows: IgnoredRow[] = [];
    let seenData = false;
    let firstGap: number | null = null;
    for (let index = headerRow; index < sheet.rows.length; index += 1) {
      const cells = sheet.rows[index] ?? [];
      const isEmpty = cells.every(
        (cell) => cell === null || String(cell).trim() === "",
      );
      if (isEmpty) {
        if (seenData && firstGap === null) firstGap = index + 1;
        continue;
      }
      seenData = true;
      const keyText =
        keyColumn !== undefined
          ? normaliseText(cells[keyColumn] ?? null)
          : undefined;
      let afterGap = false;
      if (firstGap === null) {
        if (keyText !== undefined) mainShapes.add(keyShape(keyText));
      } else {
        const looksLikeRecord =
          keyText !== undefined &&
          /\d/.test(keyText) &&
          mainShapes.has(keyShape(keyText));
        if (!looksLikeRecord) {
          ignoredRows.push({
            rowNumber: index + 1,
            reason:
              `Below the blank row ${firstGap} and its ${keyLabel} cell is not a record code like the rows above, ` +
              "so it was read as an appendix block and not imported. Remove the blank row if it is a record.",
          });
          continue;
        }
        afterGap = true;
      }
      const labelled: Record<string, string> = {};
      cells.forEach((cell, column) => {
        const label = headerLabels[column];
        const text = normaliseText(cell);
        if (label && text !== undefined) labelled[label] = text;
      });
      rows.push({
        rowNumber: index + 1,
        cell: (headerKey: string) => {
          const column = headerIndex.get(headerKey);
          return column === undefined ? null : (cells[column] ?? null);
        },
        labelled,
        isEmpty,
        afterGap,
      });
    }
    return new SheetTable(
      sheet.name,
      headerIndex,
      headerLabels,
      rows,
      ignoredRows,
    );
  }

  /** The original label of a normalised header, for messages. */
  labelFor(header: string) {
    const column = this.headerIndex.get(header);
    return column === undefined ? header : this.headerLabels[column] || header;
  }

  has(header: string) {
    return this.headerIndex.has(header);
  }

  missingHeaders(required: readonly string[]) {
    return required.filter((header) => header !== "" && !this.has(header));
  }

  /** Original header labels in column order, for register field configuration. */
  labels() {
    return this.headerLabels.filter((label) => label !== "");
  }

  /** Rows with at least one populated cell. */
  dataRows() {
    return this.rows.filter((row) => !row.isEmpty);
  }
}
