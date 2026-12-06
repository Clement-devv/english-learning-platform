import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';

export const statementMoney = (amount, currency) => {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
    .maximumFractionDigits;
  return `${currency} ${(amount / 10 ** digits).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};
export function renderStandaloneStatementPdf(report, { daily = false, byStudent = false } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true });
    doc.registerFont(
      'Regular',
      fileURLToPath(new URL('../assets/fonts/DejaVuSans.ttf', import.meta.url))
    );
    doc.registerFont(
      'Bold',
      fileURLToPath(new URL('../assets/fonts/LiberationSans-Bold.ttf', import.meta.url))
    );
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    let y = 120;
    const width = 515,
      bottom = 776;
    const centerName = (id) =>
      report.centers.find((c) => String(c._id) === String(id))?.name || 'Center';
    const newPage = () => {
      doc.addPage();
      y = 60;
      doc
        .font('Bold')
        .fontSize(10)
        .fillColor('#304e70')
        .text('E.G.O / TEACHER STATEMENT', 40, 30, { width, lineBreak: false });
    };
    const ensure = (h) => {
      if (y + h > bottom) newPage();
    };
    const text = (value, { size = 10, bold = false, color = '#29394a', gap = 5 } = {}) => {
      // The compact bold font lacks Vietnamese glyphs; use the full font for those labels.
      const font = bold && !/[^\u0000-\u00ff]/.test(String(value)) ? 'Bold' : 'Regular';
      doc.font(font).fontSize(size);
      const h = doc.heightOfString(String(value), { width });
      ensure(h + gap);
      doc.font(font).fontSize(size).fillColor(color).text(String(value), 40, y, { width });
      y += h + gap;
    };
    doc.rect(0, 0, 596, 100).fill('#20344c');
    doc
      .fillColor('#efcf97')
      .font('Bold')
      .fontSize(10)
      .text('E.G.O  /  THE TEACHER STUDIO', 40, 24);
    doc
      .fillColor('white')
      .font('Times-Bold')
      .fontSize(28)
      .text(daily ? 'Your daily teaching summary' : byStudent ? 'Monthly salary by student' : 'Earnings statement', 40, 48);
    text(report.teacherName || 'Independent teacher', { size: 16, bold: true });
    text(
      report.centers.length === 1
        ? report.centers[0].name
        : 'All centers - separate center accounts',
      { bold: true }
    );
    text(`${report.from} to ${report.to}  ---`, { color: '#526273' });
    text('Completed classes', { size: 14, bold: true, gap: 12 });
    const cols = [
      { label: 'Completed', w: 116 },
      { label: 'Class', w: 230 },
      { label: 'Minutes', w: 55 },
      { label: 'Class earnings', w: 114 },
    ];
    const header = () => {
      ensure(26);
      doc.rect(40, y, width, 24).fill('#edf0f5');
      let x = 40;
      for (const c of cols) {
        doc
          .font('Bold')
          .fontSize(9)
          .fillColor('#20344c')
          .text(c.label, x + 5, y + 7, { width: c.w - 10 });
        x += c.w;
      }
      y += 26;
    };
    if (!byStudent) header();
    if (!report.entries.length) text('No completed classes in this date range.');
    const sortedEntries = [...report.entries].sort(
      (a, b) =>
        centerName(a.centerId).localeCompare(centerName(b.centerId)) ||
        String(a.centerId).localeCompare(String(b.centerId)) ||
        (byStudent && (a.student.localeCompare(b.student) || String(a.studentId || '').localeCompare(String(b.studentId || '')))) ||
        +new Date(a.date) - +new Date(b.date)
    );
    const keyOf = row => JSON.stringify([row.centerId, row.studentId || row.student]);
    const counts = new Map();
    if (byStudent) for (const row of sortedEntries) {
      const key = keyOf(row);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let previousGroup;
    for (const row of sortedEntries) {
      if (byStudent && previousGroup !== keyOf(row)) {
        if (previousGroup !== undefined) y += 12;
        previousGroup = keyOf(row);
        const count = counts.get(previousGroup);
        ensure(115);
        text(`${row.student} · ${centerName(row.centerId)} · ${count} completed ${count === 1 ? 'class' : 'classes'}`, { bold: true });
        header();
      }
      const date = new Intl.DateTimeFormat('en-GB', {
        timeZone: report.timezone,
        dateStyle: 'medium',
      }).format(new Date(row.date));
      const label = byStudent ? row.title : `${row.title}\n${row.student} · ${centerName(row.centerId)}`;
      const values = [
        date,
        label,
        String(row.duration),
        statementMoney(row.amountMinor, row.currency),
      ];
      doc.font('Regular').fontSize(9);
      const height =
        Math.max(...values.map((v, i) => doc.heightOfString(v, { width: cols[i].w - 10 }))) + 10;
      if (y + height > bottom) {
        newPage();
        header();
      }
      let x = 40;
      values.forEach((v, i) => {
        doc
          .font('Regular')
          .fontSize(9)
          .fillColor('#29394a')
          .text(v, x + 5, y + 6, { width: cols[i].w - 10 });
        x += cols[i].w;
      });
      y += height;
      doc.moveTo(40, y).lineTo(555, y).strokeColor('#dce5df').stroke();
    }
    y += 4;
    y += 6;
    if (report.payments.length) text('Payments received in this period', { size: 14, bold: true });

    for (const payment of report.payments)
      text(
        `${new Intl.DateTimeFormat('en-GB', { timeZone: report.timezone, dateStyle: 'medium' }).format(new Date(payment.receivedAt))} | ${centerName(payment.centerId)} | ${payment.note || 'Payment received'}: ${statementMoney(payment.amountMinor, payment.currency)}`
      );
    if (report.payments.length) text(
      'Receipts are recorded by center, not linked to individual classes. The period balance below is net earnings less receipts dated in this period; it is not an all-time account balance.',
      { size: 8, color: '#526273' }
    );
    y += 8;
    for (const total of report.totals) {
      const charges = report.charges.filter(charge =>
        String(charge.centerId) === String(total.centerId) && charge.currency === total.currency
      );
      for (const charge of charges) {
        text(`${charge.month} · ${charge.name}    ${statementMoney(charge.amountMinor, charge.currency)}`, { gap: 5 });
      }
      const lines = [
        [`${total.centerName || centerName(total.centerId)} · ${total.lessons} completed classes`, 11],
        [`Gross salary: ${statementMoney(total.gross, total.currency)}    Charges: ${statementMoney(total.charges, total.currency)}`, 9],
        [`Final salary: ${statementMoney(total.net, total.currency)}`, 14],
        [`Received: ${statementMoney(total.received, total.currency)}    ${total.outstanding < 0 ? "Receipts above net" : "Outstanding"}: ${statementMoney(Math.abs(total.outstanding), total.currency)}`, 9],
      ];
      const inner = { width: width - 20 };
      const heights = lines.map(([label, size]) => doc.font('Regular').fontSize(size).heightOfString(label, inner));
      const height = heights.reduce((sum, h) => sum + h + 3, 13);
      ensure(height);
      doc.rect(40, y, width, height).fill('#fbf2e3');
      y += 7;
      lines.forEach(([label, size], i) => {
        doc.font('Regular').fontSize(size).fillColor('#20344c').text(label, 50, y, inner);
        y += heights[i] + 3;
      });
      y += 12;
    }
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc
        .font('Regular')
        .fontSize(8)
        .fillColor('#65796f')
        .text(
          `E.G.O | Generated ${new Date(report.generatedAt).toISOString().slice(0, 10)}`,
          40,
          802,
          { lineBreak: false }
        );
      doc.text(`${i + 1} / ${range.count}`, 505, 802, { lineBreak: false });
    }
    doc.end();
  });
}
