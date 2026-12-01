import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  AppDatabaseState,
  formatDateDDMMYYYY,
} from '../domain/ledgerEngine';
import { ReportSectionData } from './balanceSheetReport';

export interface ExportDocumentPayload {
  format: 'pdf' | 'csv' | 'json';
  filename: string;
  mimeType: string;
  title: string;
  subtitle?: string;
  summaryMetrics?: Array<{ label: string; value: string }>;
  headers?: string[];
  rows?: (string | number)[][];
  sections?: ReportSectionData[];
  blob: Blob;
  base64Data: string;
  dataUrl: string;
  plainTextSummary: string;
}

type ExportListener = (payload: ExportDocumentPayload) => void;
const exportListeners = new Set<ExportListener>();

export function subscribeToExports(listener: ExportListener): () => void {
  exportListeners.add(listener);
  return () => {
    exportListeners.delete(listener);
  };
}

function notifyExportListeners(payload: ExportDocumentPayload): void {
  exportListeners.forEach((listener) => listener(payload));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function stringToUtf8Base64(text: string): {
  bytes: Uint8Array;
  base64: string;
} {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  return {
    bytes,
    base64: bytesToBase64(bytes),
  };
}

function buildPlainTextReport(
  title: string,
  subtitle: string,
  summaryMetrics: Array<{ label: string; value: string }>,
  sections: ReportSectionData[]
): string {
  const lines: string[] = [];
  lines.push(`*FRIENDS SAVINGS & LOAN MANAGER*`);
  lines.push(`*${title}*`);
  if (subtitle) lines.push(subtitle);
  lines.push(
    `Generated: ${formatDateDDMMYYYY(new Date().toISOString().slice(0, 10))}`
  );
  lines.push('----------------------------------------');

  if (summaryMetrics.length > 0) {
    for (const m of summaryMetrics) {
      lines.push(`• ${m.label}: ${m.value}`);
    }
    lines.push('----------------------------------------');
  }

  for (const sec of sections) {
    if (sec.title) {
      lines.push('');
      lines.push(`*${sec.title}*`);
    }
    if (sec.subtitle) {
      lines.push(sec.subtitle);
    }
    if (sec.headers.length > 0) {
      lines.push(sec.headers.join(' | '));
      lines.push('----------------------------------------');
      if (sec.rows.length === 0) {
        lines.push('No entries recorded.');
      } else {
        for (const r of sec.rows) {
          lines.push(r.map((c) => String(c ?? '')).join(' | '));
        }
      }
    }
  }

  return lines.join('\n');
}

/**
 * Generates a real, multi-page binary PDF-1.4 file supporting one or more sections.
 */
function buildMultiPagePdfBytes(
  reportTitle: string,
  subtitle: string,
  summaryMetrics: Array<{ label: string; value: string }>,
  sections: ReportSectionData[]
): Uint8Array {
  const sanitizePdfText = (input: string | number): string => {
    return String(input ?? '')
      .replace(/₹/g, 'Rs.')
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  };

  const wrapLine = (text: string, maxChars: number): string[] => {
    if (text.length <= maxChars) return [text];
    const words = text.split(' ');
    const out: string[] = [];
    let current = '';
    for (const w of words) {
      if ((current + ' ' + w).trim().length <= maxChars) {
        current = (current + ' ' + w).trim();
      } else {
        if (current) out.push(current);
        current = w.length > maxChars ? w.slice(0, maxChars - 1) + '.' : w;
      }
    }
    if (current) out.push(current);
    return out;
  };

  const allLines: Array<{ text: string; size: number; bold?: boolean }> = [];
  allLines.push({
    text: 'FRIENDS SAVINGS & INTEREST-FREE LOAN MANAGER',
    size: 13,
    bold: true,
  });
  for (const tLine of wrapLine(sanitizePdfText(reportTitle), 76)) {
    allLines.push({ text: tLine, size: 11, bold: true });
  }
  for (const sLine of wrapLine(sanitizePdfText(subtitle), 95)) {
    allLines.push({ text: sLine, size: 8.5 });
  }
  allLines.push({ text: '='.repeat(95), size: 8 });

  if (summaryMetrics.length > 0) {
    const metricChunks: string[] = [];
    let currentChunk = '';
    for (const m of summaryMetrics) {
      const part = `${sanitizePdfText(m.label)}: ${sanitizePdfText(m.value)}`;
      if ((currentChunk + '  |  ' + part).length > 94) {
        if (currentChunk) metricChunks.push(currentChunk);
        currentChunk = part;
      } else {
        currentChunk = currentChunk ? `${currentChunk}  |  ${part}` : part;
      }
    }
    if (currentChunk) metricChunks.push(currentChunk);

    for (const chunk of metricChunks) {
      allLines.push({ text: chunk, size: 8.5, bold: true });
    }
    allLines.push({ text: '-'.repeat(95), size: 8 });
  }

  for (const sec of sections) {
    allLines.push({ text: '', size: 6 });
    if (sec.title) {
      allLines.push({
        text: sanitizePdfText(sec.title).toUpperCase(),
        size: 10,
        bold: true,
      });
    }
    if (sec.subtitle) {
      for (const s of wrapLine(sanitizePdfText(sec.subtitle), 95)) {
        allLines.push({ text: s, size: 8 });
      }
    }

    if (sec.headers.length > 0) {
      const maxLineWidth = 96;
      const rawWidths = sec.headers.map((h, colIdx) => {
        const maxDataLen = sec.rows.reduce((acc, r) => {
          const len = sanitizePdfText(r[colIdx] ?? '').length;
          return Math.max(acc, len);
        }, sanitizePdfText(h).length);
        return Math.max(8, maxDataLen);
      });

      // Scale down proportionally if total row width exceeds page width
      const gapTotal = Math.max(0, sec.headers.length - 1) * 2;
      const available = maxLineWidth - gapTotal;
      const rawSum = rawWidths.reduce((s, w) => s + w, 0);
      const colWidths = rawWidths.map((w) =>
        rawSum <= available
          ? w
          : Math.max(7, Math.floor((w / rawSum) * available))
      );

      const formatRowText = (cells: (string | number)[]) =>
        cells
          .map((c, idx) => {
            const clean = sanitizePdfText(c);
            const w = colWidths[idx] || 10;
            return clean.length > w
              ? clean.slice(0, Math.max(1, w - 1)) + '.'
              : clean.padEnd(w, ' ');
          })
          .join('  ');

      allLines.push({
        text: formatRowText(sec.headers),
        size: 7.5,
        bold: true,
      });
      allLines.push({ text: '-'.repeat(95), size: 7.5 });

      if (sec.rows.length === 0) {
        allLines.push({ text: 'No records available.', size: 8 });
      } else {
        for (const row of sec.rows) {
          allLines.push({ text: formatRowText(row), size: 7.5 });
        }
      }
    }
  }

  // Paginate lines across multiple A4-ish pages (612 x 842 pt)
  const pagesLines: Array<Array<{ text: string; size: number; bold?: boolean }>> =
    [];
  let currentPage: Array<{ text: string; size: number; bold?: boolean }> = [];
  let y = 804;
  const minY = 52;

  for (const line of allLines) {
    const step = line.size + 4.5;
    if (y - step < minY && currentPage.length > 0) {
      pagesLines.push(currentPage);
      currentPage = [];
      y = 804;
    }
    currentPage.push(line);
    y -= step;
  }
  if (currentPage.length > 0) {
    pagesLines.push(currentPage);
  }
  if (pagesLines.length === 0) {
    pagesLines.push([{ text: 'Empty Report', size: 10 }]);
  }

  const totalPages = pagesLines.length;
  const generatedLabel = formatDateDDMMYYYY(new Date().toISOString().slice(0, 10));

  // Object numbering:
  // 1: Catalog
  // 2: Pages
  // 3: Font F1 (/Courier)
  // 4: Font F2 (/Courier-Bold)
  // For each page i (0..totalPages-1):
  //   pageObjId = 5 + i*2
  //   contentObjId = 6 + i*2
  const pageObjectIds: number[] = [];
  const objects: string[] = [];

  for (let i = 0; i < totalPages; i++) {
    pageObjectIds.push(5 + i * 2);
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjectIds
      .map((id) => `${id} 0 R`)
      .join(' ')}] /Count ${totalPages} >>\nendobj\n`
  );
  objects.push(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n'
  );
  objects.push(
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>\nendobj\n'
  );

  for (let i = 0; i < totalPages; i++) {
    const pageId = 5 + i * 2;
    const contentId = 6 + i * 2;
    const pageLines = pagesLines[i];

    let curY = 804;
    const ops: string[] = ['BT'];
    for (const line of pageLines) {
      if (line.text) {
        const fontKey = line.bold ? '/F2' : '/F1';
        ops.push(`${fontKey} ${line.size} Tf`);
        ops.push(`1 0 0 1 32 ${curY.toFixed(1)} Tm`);
        ops.push(`(${line.text}) Tj`);
      }
      curY -= line.size + 4.5;
    }

    // Footer on every page
    ops.push('/F1 7.5 Tf');
    ops.push('1 0 0 1 32 28 Tm');
    ops.push(
      `(Friends Savings & Loan Manager | Generated ${generatedLabel} | Page ${
        i + 1
      } of ${totalPages}) Tj`
    );
    ops.push('ET');
    const streamData = ops.join('\n');

    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>\nendobj\n`
    );
    objects.push(
      `${contentId} 0 obj\n<< /Length ${streamData.length} >>\nstream\n${streamData}\nendstream\nendobj\n`
    );
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;

  const encoder = new TextEncoder();
  return encoder.encode(pdf);
}

/**
 * Exports a single-section Excel (.CSV) report.
 */
export function exportTableToExcelCSV(
  filename: string,
  title: string,
  headers: string[],
  rows: (string | number)[][]
): void {
  exportMultiSectionToExcelCSV(filename, title, '', [], [
    { title: '', headers, rows },
  ]);
}

/**
 * Exports a multi-section Excel-compatible (.CSV) spreadsheet with UTF-8 BOM for ₹ symbol support.
 */
export function exportMultiSectionToExcelCSV(
  filename: string,
  title: string,
  subtitle: string,
  summaryMetrics: Array<{ label: string; value: string }>,
  sections: ReportSectionData[]
): void {
  const escapeCell = (val: string | number) => {
    const str = String(val ?? '');
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const lines: string[] = [
    escapeCell(title),
    subtitle ? escapeCell(subtitle) : '',
    `Generated on,${formatDateDDMMYYYY(new Date().toISOString().slice(0, 10))}`,
    '',
  ].filter((l, idx) => idx !== 1 || Boolean(subtitle));

  if (summaryMetrics.length > 0) {
    lines.push('GROUP SUMMARY');
    for (const m of summaryMetrics) {
      lines.push(`${escapeCell(m.label)},${escapeCell(m.value)}`);
    }
    lines.push('');
  }

  for (const sec of sections) {
    if (sec.title) {
      lines.push(escapeCell(sec.title));
    }
    if (sec.subtitle) {
      lines.push(escapeCell(sec.subtitle));
    }
    if (sec.headers.length > 0) {
      lines.push(sec.headers.map(escapeCell).join(','));
      for (const r of sec.rows) {
        lines.push(r.map(escapeCell).join(','));
      }
      lines.push('');
    }
  }

  const csvContent = '\uFEFF' + lines.join('\r\n');
  const finalFilename = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  const { bytes, base64 } = stringToUtf8Base64(csvContent);
  const blob = new Blob([bytes.buffer as ArrayBuffer], {
    type: 'text/csv;charset=utf-8;',
  });
  const dataUrl = `data:text/csv;charset=utf-8;base64,${base64}`;

  const plainTextSummary = buildPlainTextReport(
    title,
    subtitle || 'Excel (.CSV) Export',
    summaryMetrics,
    sections
  );

  const payload: ExportDocumentPayload = {
    format: 'csv',
    filename: finalFilename,
    mimeType: 'text/csv',
    title,
    subtitle: subtitle || 'Excel-Compatible Spreadsheet (.CSV)',
    summaryMetrics,
    headers: sections[0]?.headers,
    rows: sections[0]?.rows,
    sections,
    blob,
    base64Data: base64,
    dataUrl,
    plainTextSummary,
  };

  if (!Capacitor.isNativePlatform()) {
    triggerBrowserDownload(blob, finalFilename);
  }
  notifyExportListeners(payload);
}

/**
 * Exports a single-section report to multi-page PDF.
 */
export function exportReportToPDF(
  filename: string,
  reportTitle: string,
  subtitle: string,
  summaryMetrics: Array<{ label: string; value: string }>,
  headers: string[],
  rows: (string | number)[][]
): void {
  exportMultiSectionReportToPDF(
    filename,
    reportTitle,
    subtitle,
    summaryMetrics,
    [{ title: '', headers, rows }]
  );
}

/**
 * Generates a multi-section, multi-page binary PDF-1.4 document and opens the Export & Share Sheet.
 */
export function exportMultiSectionReportToPDF(
  filename: string,
  reportTitle: string,
  subtitle: string,
  summaryMetrics: Array<{ label: string; value: string }>,
  sections: ReportSectionData[]
): void {
  const pdfBytes = buildMultiPagePdfBytes(
    reportTitle,
    subtitle,
    summaryMetrics,
    sections
  );
  const base64 = bytesToBase64(pdfBytes);
  const finalFilename = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
  const blob = new Blob([pdfBytes.buffer as ArrayBuffer], {
    type: 'application/pdf',
  });
  const dataUrl = `data:application/pdf;base64,${base64}`;

  const plainTextSummary = buildPlainTextReport(
    reportTitle,
    subtitle,
    summaryMetrics,
    sections
  );

  const payload: ExportDocumentPayload = {
    format: 'pdf',
    filename: finalFilename,
    mimeType: 'application/pdf',
    title: reportTitle,
    subtitle,
    summaryMetrics,
    headers: sections[0]?.headers,
    rows: sections[0]?.rows,
    sections,
    blob,
    base64Data: base64,
    dataUrl,
    plainTextSummary,
  };

  if (!Capacitor.isNativePlatform()) {
    triggerBrowserDownload(blob, finalFilename);
  }
  notifyExportListeners(payload);
}

/**
 * Exports full JSON database backup
 */
export function exportDatabaseBackupJSON(state: AppDatabaseState): void {
  const json = JSON.stringify(state, null, 2);
  const { bytes, base64 } = stringToUtf8Base64(json);
  const blob = new Blob([bytes.buffer as ArrayBuffer], {
    type: 'application/json',
  });
  const datePart = formatDateDDMMYYYY(state.settings.currentReferenceDate);
  const finalFilename = `FriendsSavings_Backup_${datePart}.json`;
  const dataUrl = `data:application/json;base64,${base64}`;

  const payload: ExportDocumentPayload = {
    format: 'json',
    filename: finalFilename,
    mimeType: 'application/json',
    title: `Complete Database Backup (${datePart})`,
    subtitle: `${state.members.length} members · ${state.transactions.length} transactions · ${state.loans.length} loans`,
    blob,
    base64Data: base64,
    dataUrl,
    plainTextSummary: json,
  };

  if (!Capacitor.isNativePlatform()) {
    triggerBrowserDownload(blob, finalFilename);
  }
  notifyExportListeners(payload);
}

/**
 * Saves or downloads the exported file on both Native Android APK (Capacitor Filesystem + Share)
 * and Desktop/Mobile Browsers.
 */
export async function saveOrDownloadExport(
  payload: ExportDocumentPayload
): Promise<{
  method: 'native-documents' | 'native-share' | 'browser-download';
  message: string;
}> {
  if (Capacitor.isNativePlatform()) {
    // 1. Write binary data to app cache so we always have a guaranteed shareable URI
    const cacheRes = await Filesystem.writeFile({
      path: payload.filename,
      data: payload.base64Data,
      directory: Directory.Cache,
    });

    // 2. Save permanent copy into phone's Documents/FriendsSavings folder
    try {
      const docPath = `FriendsSavings/${payload.filename}`;
      await Filesystem.writeFile({
        path: docPath,
        data: payload.base64Data,
        directory: Directory.Documents,
        recursive: true,
      });
      return {
        method: 'native-documents',
        message: `Saved to Documents/${docPath}`,
      };
    } catch {
      // If Documents directory is restricted on an older Android version, open Share/Save sheet
      await Share.share({
        title: payload.title,
        text: payload.subtitle || payload.title,
        files: [cacheRes.uri],
        dialogTitle: `Save or Share ${payload.filename}`,
      });
      return {
        method: 'native-share',
        message: `Opened phone Save / Share sheet for ${payload.filename}.`,
      };
    }
  }

  triggerBrowserDownload(payload.blob, payload.filename);
  return {
    method: 'browser-download',
    message: `Downloaded ${payload.filename}.`,
  };
}

/**
 * Shares the actual generated PDF / CSV / JSON file (or formatted summary) using Android native Share sheet
 * so the user can send it directly to WhatsApp, Drive, or Files.
 */
export async function shareExportPayload(
  payload: ExportDocumentPayload
): Promise<{ message: string }> {
  if (Capacitor.isNativePlatform()) {
    const cacheRes = await Filesystem.writeFile({
      path: payload.filename,
      data: payload.base64Data,
      directory: Directory.Cache,
    });
    await Share.share({
      title: payload.title,
      text: payload.plainTextSummary,
      files: [cacheRes.uri],
      dialogTitle: `Share ${payload.filename}`,
    });
    return { message: `Shared ${payload.filename} via Android Share Sheet.` };
  }

  const file = new File([payload.blob], payload.filename, {
    type: payload.mimeType,
  });

  if (
    typeof navigator !== 'undefined' &&
    navigator.canShare &&
    navigator.canShare({ files: [file] })
  ) {
    await navigator.share({
      title: payload.title,
      text: payload.subtitle || payload.title,
      files: [file],
    });
    return { message: `Shared ${payload.filename} via device share sheet.` };
  }

  if (typeof navigator !== 'undefined' && navigator.share) {
    await navigator.share({
      title: payload.title,
      text: payload.plainTextSummary,
    });
    return { message: 'Shared report summary via device share sheet.' };
  }

  triggerBrowserDownload(payload.blob, payload.filename);
  return { message: `Downloaded ${payload.filename}.` };
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  } catch {
    // Fallback handled via ExportPreviewModal
  }
}
