import http from "node:http";
import type { AddressInfo } from "node:net";
import { PDFDocument, StandardFonts } from "pdf-lib";

// A tiny local server that serves PDF fixtures generated in-memory by pdf-lib —
// nothing is committed to the repo (keeps the repo free of binary fixtures).
// Different paths carry different Content-Type / Content-Disposition so the DNR
// takeover matrix can be exercised for real.

export type PdfServer = {
  url: string; // e.g. http://127.0.0.1:54321
  pdfUrl: string; // convenience: the plain 1-page PDF (application/pdf)
  threeUrl: string; // 3-page PDF, for multi-page markup
  // Registers arbitrary bytes (e.g. a saved-and-captured PDF) under a fresh
  // URL so a markup round-trip test can reopen exactly what it just saved.
  serveBytes: (bytes: number[] | Uint8Array) => string;
  close: () => Promise<void>;
};

async function makeTextPdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`pdfNerd selectable text page ${i + 1} alpha beta gamma delta`, {
      x: 50,
      y: 700,
      size: 16,
      font,
    });
    page.drawText("second line words one two three four five", {
      x: 50,
      y: 660,
      size: 16,
      font,
    });
  }
  return Buffer.from(await doc.save());
}

export async function startPdfServer(): Promise<PdfServer> {
  const onePage = await makeTextPdf(1);
  const threePage = await makeTextPdf(3);
  const dynamic = new Map<string, Buffer>();
  let dynamicCounter = 0;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://localhost");
    const send = (body: Buffer, ct: string, extra: Record<string, string> = {}) => {
      res.writeHead(200, {
        "content-type": ct,
        "content-length": String(body.length),
        ...extra,
      });
      res.end(body);
    };
    if (u.pathname.startsWith("/pdf/dynamic/")) {
      const body = dynamic.get(u.pathname);
      if (body) {
        return send(body, "application/pdf");
      }
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("not found");
    }
    switch (u.pathname) {
      case "/pdf/plain.pdf":
        return send(onePage, "application/pdf");
      case "/pdf/three.pdf":
        return send(threePage, "application/pdf");
      case "/pdf/octet.pdf": // wrong MIME + .pdf name -> should still take over
        return send(onePage, "application/octet-stream");
      case "/pdf/attach.pdf": // main-frame attachment -> still takes over
        return send(onePage, "application/pdf", {
          "content-disposition": 'attachment; filename="attach.pdf"',
        });
      case "/pdf/nodisp.bin": // octet, no .pdf, no disposition -> NOT taken over
        return send(onePage, "application/octet-stream");
      default:
        res.writeHead(404, { "content-type": "text/plain" });
        return res.end("not found");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    pdfUrl: `${url}/pdf/plain.pdf`,
    threeUrl: `${url}/pdf/three.pdf`,
    serveBytes: (bytes: number[] | Uint8Array) => {
      const path = `/pdf/dynamic/${dynamicCounter++}.pdf`;
      dynamic.set(path, Buffer.from(bytes as any));
      return `${url}${path}`;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
