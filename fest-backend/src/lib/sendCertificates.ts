// Emails winners their certificate of merit through the SHOURYA'26 Gmail sender (src/lib/mailer.ts).
//
//   bun run certificates -- <winners.csv>                       preview only: writes the emails as HTML files, sends nothing
//   bun run certificates -- <winners.csv> --test you@gmail.com  sends every email to that address instead of the winner
//   bun run certificates -- <winners.csv> --send                sends to the winners
//
// Options: --env <file> (default .env.production, for the GMAIL_* / SMTP_* settings), --only <email> (one winner).
//
// winners.csv has a header row with these columns (paths are relative to the CSV's folder):
//   name,email,position,event,template,certificate_name,certificate,preview
//   Jaisika Pradhan,jaisika@example.com,1st Place,VYOM 24-Hour Hackathon (AI/ML Track),hackathon-aiml-1st.jpg,,,
// Give each row a template or a certificate:
//  - template: a .jpg/.png certificate for that event and place. The winner's name is written on the name line
//    (whatever name is already there is painted over, so any winner's certificate works as a template).
//    certificate_name is the name printed on it; it defaults to name.
//  - certificate: a ready-made .jpg, .png or .pdf, sent as is. For a PDF, the email shows preview (an image),
//    or an image next to it with the same name, when there is one.
// Either way the winner gets a one-page PDF attached and the certificate shown in the email.
//
// --send records every delivered email in <winners.csv>.sent.log and skips those on the next run, so it is safe to
// re-run after a failure.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { PDFDocument } from "pdf-lib";
import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";
import { mailConfigured, sendMail, type MailMessage } from "./mailer.ts";

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../public");
const SEND_GAP_MS = 1500;
const FONT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../assets/fonts/Montserrat.ttf");

// Where the name goes on the SHOURYA'26 certificate, as fractions of the image size (measured on the 1600×1131
// certificate): the white strip above the name line, the text centre and baseline, and the cap height.
const NAME_AREA = { left: 0.36, right: 0.66, top: 0.488, bottom: 0.53 };
const NAME_TEXT = { centerX: 0.497, baseline: 0.5208, capHeight: 0.0221, maxWidth: 0.55, color: "#1f1d1e" };

type Winner = {
    name: string;
    email: string;
    position: string;
    event: string;
    template: string;
    certificateName: string;
    certificate: string;
    preview: string;
};
type Image = { content: Buffer; contentType: string };

function escapeHtml(value: string) {
    return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// Minimal CSV reader: commas, double-quoted fields with "" escapes, CRLF or LF line ends.
function parseCsv(text: string) {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') field += c, i++;
            else if (c === '"') quoted = false;
            else field += c;
        } else if (c === '"') quoted = true;
        else if (c === ",") row.push(field), (field = "");
        else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            row.push(field), rows.push(row), (row = []), (field = "");
        } else field += c;
    }
    if (field || row.length) row.push(field), rows.push(row);
    return rows.filter((r) => r.some((v) => v.trim()));
}

function readWinners(csvFile: string): Winner[] {
    const [header, ...rows] = parseCsv(fs.readFileSync(csvFile, "utf8").replace(/^﻿/, ""));
    if (!header) throw new Error(`${csvFile} is empty`);
    const columns = header.map((h) => h.trim().toLowerCase());
    for (const required of ["name", "email", "position", "event"]) {
        if (!columns.includes(required)) throw new Error(`${csvFile} needs a "${required}" column`);
    }
    if (!columns.includes("template") && !columns.includes("certificate")) {
        throw new Error(`${csvFile} needs a "template" or "certificate" column`);
    }
    const dir = path.dirname(csvFile);
    return rows.map((cells, i) => {
        const get = (key: string) => (cells[columns.indexOf(key)] ?? "").trim();
        const file = (key: string) => get(key) && path.resolve(dir, get(key));
        const winner = {
            name: get("name"),
            email: get("email"),
            position: get("position"),
            event: get("event"),
            template: file("template"),
            certificateName: get("certificate_name") || get("name"),
            certificate: file("certificate"),
            preview: file("preview"),
        };
        const missing = (["name", "email", "position", "event"] as const).filter((k) => !winner[k]);
        if (missing.length) throw new Error(`Row ${i + 2}: missing ${missing.join(", ")}`);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(winner.email)) throw new Error(`Row ${i + 2}: "${winner.email}" isn't an email`);
        if (!winner.template && !winner.certificate) throw new Error(`Row ${i + 2}: give a template or a certificate`);
        for (const f of [winner.template, winner.certificate, winner.preview].filter(Boolean)) {
            if (!fs.existsSync(f)) throw new Error(`Row ${i + 2}: file not found: ${f}`);
        }
        if (winner.template && !imageType(winner.template)) throw new Error(`Row ${i + 2}: the template must be a .jpg or .png`);
        return winner;
    });
}

function imageType(file: string) {
    const ext = path.extname(file).toLowerCase();
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".png") return "image/png";
    return undefined;
}

function readImage(file: string): Image {
    const contentType = imageType(file);
    if (!contentType) throw new Error(`${file} must be a .jpg or .png`);
    return { content: fs.readFileSync(file), contentType };
}

// A one-page PDF the size of the certificate image, landscape A4 width.
async function imageToPdf(image: Image) {
    const pdf = await PDFDocument.create();
    const embedded = image.contentType === "image/png" ? await pdf.embedPng(image.content) : await pdf.embedJpg(image.content);
    const width = 842;
    const height = (embedded.height / embedded.width) * width;
    pdf.addPage([width, height]).drawImage(embedded, { x: 0, y: 0, width, height });
    pdf.setTitle("SHOURYA'26 Certificate of Merit");
    return Buffer.from(await pdf.save());
}

// The template with the winner's name written on the name line, as a JPEG.
async function writeName(template: string, name: string): Promise<Image> {
    if (!GlobalFonts.has("Montserrat")) GlobalFonts.registerFromPath(FONT_FILE, "Montserrat");
    const img = await loadImage(fs.readFileSync(template));
    const { width: w, height: h } = img;
    const canvas = createCanvas(w, h);
    const g = canvas.getContext("2d");
    g.drawImage(img, 0, 0);
    g.fillStyle = "#ffffff";
    g.fillRect(NAME_AREA.left * w, NAME_AREA.top * h, (NAME_AREA.right - NAME_AREA.left) * w, (NAME_AREA.bottom - NAME_AREA.top) * h);
    const text = name.toUpperCase();
    // Montserrat's capital letters are 0.7 of the font size.
    let size = (NAME_TEXT.capHeight * h) / 0.7;
    g.font = `${size}px Montserrat`;
    const widest = NAME_TEXT.maxWidth * w;
    const measured = g.measureText(text).width;
    if (measured > widest) g.font = `${(size *= widest / measured)}px Montserrat`;
    // A wider name needs more of the strip cleared.
    const half = Math.min(g.measureText(text).width, widest) / 2 + size * 0.3;
    g.fillRect(NAME_TEXT.centerX * w - half, NAME_AREA.top * h, half * 2, (NAME_AREA.bottom - NAME_AREA.top) * h);
    g.fillStyle = NAME_TEXT.color;
    g.textAlign = "center";
    g.textBaseline = "alphabetic";
    g.fillText(text, NAME_TEXT.centerX * w, NAME_TEXT.baseline * h);
    return { content: Buffer.from(await canvas.encode("jpeg", 92)), contentType: "image/jpeg" };
}

async function certificateFiles(winner: Winner) {
    if (winner.template) {
        const image = await writeName(winner.template, winner.certificateName);
        return { pdf: await imageToPdf(image), image };
    }
    if (imageType(winner.certificate)) {
        const image = readImage(winner.certificate);
        return { pdf: await imageToPdf(image), image };
    }
    if (path.extname(winner.certificate).toLowerCase() !== ".pdf") throw new Error(`${winner.certificate} must be a .jpg, .png or .pdf`);
    const base = winner.certificate.slice(0, -4);
    const preview = winner.preview || [".jpg", ".jpeg", ".png"].map((ext) => base + ext).find((f) => fs.existsSync(f));
    return { pdf: fs.readFileSync(winner.certificate), image: preview ? readImage(preview) : undefined };
}

function pdfName(winner: Winner) {
    return `Shourya2026-Certificate-${winner.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")}.pdf`;
}

export function certificateEmail(winner: Winner, hasPreview: boolean) {
    const h = { name: escapeHtml(winner.name), position: escapeHtml(winner.position), event: escapeHtml(winner.event) };
    const gold = "#f3d27a";
    const serif = "Georgia,'Times New Roman',serif";
    const strong = (value: string) => `<strong style="color:${gold}">${value}</strong>`;
    const preview = hasPreview
        ? `<img src="cid:certificate" width="440" alt="Your certificate of merit" style="display:block;width:100%;max-width:440px;height:auto;margin:0 auto 16px;border:0">`
        : "";
    return {
        subject: `Your Shourya 2026 certificate | ${winner.position}, ${winner.event}`,
        text: [
            `Congratulations, ${winner.name}!`,
            "",
            `Your ${winner.position} in ${winner.event} at Shourya 2026 was earned with real skill and effort, and the whole organising team is proud of what you achieved.`,
            "",
            "We also owe you an apology. Your certificate has reached you later than promised, because of circumstances beyond our control. We know you were waiting, and we are sorry for the delay and grateful for your patience.",
            "",
            "Your certificate is attached to this email as a PDF. Please download and keep it safe.",
            "",
            "Thank you for making Shourya 2026 what it was. We hope to see you again next year.",
            "",
            "With warm regards,",
            "Shourya Organising Team",
            "Department of Computer Science and Engineering, MVSREC",
        ].join("\n"),
        html: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"></head>
<body style="margin:0;padding:24px 12px;background:#0b0a10;font-family:${serif};color:#e6dfd0">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#07060c" style="max-width:600px;margin:0 auto;background:#07060c;background-image:linear-gradient(180deg,#020203 0%,#0a0818 55%,#251454 100%);border:1px solid #3a2e1a;border-top:3px solid #d9a93f">
<tr><td style="padding:34px 28px 0;text-align:center">
<img src="cid:shourya-logo" width="440" alt="Shourya" style="display:block;width:100%;max-width:440px;height:auto;margin:0 auto;border:0">
<div style="margin:18px 0 0;font-size:12px;letter-spacing:4px;color:#e9dcc0">SANGAMAM 2K26 &nbsp;|&nbsp; MVSREC &nbsp;|&nbsp; 16–17 OCTOBER 2026</div>
<div style="width:70px;height:1px;background:#d9a93f;margin:28px auto 22px;line-height:1px;font-size:1px">&nbsp;</div>
<div style="font-size:11px;letter-spacing:4px;color:#d9a93f">CONGRATULATIONS</div>
<h1 style="margin:10px 0 22px;font-family:${serif};font-size:28px;line-height:1.25;font-weight:bold;color:${gold}">You made Shourya shine.</h1>
</td></tr>
<tr><td style="padding:0 28px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#141016;border:1px solid #8a6d2b">
<tr><td style="padding:20px 16px;text-align:center">
<div style="font-size:24px;font-weight:bold;letter-spacing:5px;color:${gold}">${h.position.toUpperCase()}</div>
<div style="margin-top:8px;font-size:13px;color:#efe6d2">${h.event}</div>
</td></tr></table>
</td></tr>
<tr><td style="padding:24px 28px 0;font-size:15px;line-height:1.75;color:#e6dfd0">
<p style="margin:0 0 16px">Congratulations, ${strong(h.name)}! Your ${strong(h.position)} in ${strong(h.event)} at Shourya 2026 was earned with real skill and effort, and the whole organising team is proud of what you achieved.</p>
<p style="margin:0 0 24px">We also owe you an apology. Your certificate has reached you later than promised, because of circumstances beyond our control. We know you were waiting, and we are sorry for the delay and grateful for your patience.</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#120f0c;border:2px solid #6b5524">
<tr><td style="padding:20px 18px;text-align:center">
${preview}<div style="font-size:11px;letter-spacing:4px;color:#d9a93f">YOUR CERTIFICATE</div>
<div style="margin-top:6px;font-size:14px;line-height:1.6;color:#ffffff">is attached to this email as a PDF.<br>Please download and keep it safe.</div>
</td></tr></table>
<p style="margin:24px 0 20px">Thank you for making Shourya 2026 what it was. We hope to see you again next year.</p>
<p style="margin:0 0 30px">With warm regards,<br>${strong("Shourya Organising Team")}<br><span style="font-size:13px;color:#a49a86">Department of Computer Science and Engineering, MVSREC</span></p>
</td></tr>
<tr><td style="padding:22px 28px;text-align:center;background:#050407;border-top:1px solid #2a2218">
<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:0 auto"><tr><td bgcolor="#ffffff" style="background:#ffffff;border-radius:50%;padding:7px;line-height:0">
<img src="cid:mvsr-logo" width="60" height="56" alt="Maturi Venkata Subba Rao Engineering College" style="display:block;border:0">
</td></tr></table>
<div style="margin-top:10px;font-size:12px;color:#8f8676">Maturi Venkata Subba Rao Engineering College, Hyderabad</div>
<div style="margin-top:6px;font-size:12px"><a href="https://shouryacse.com" style="color:#d9a93f;text-decoration:none">shouryacse.com</a> <span style="color:#5b5341">·</span> <a href="https://instagram.com/shourya_cse" style="color:#d9a93f;text-decoration:none">@shourya_cse</a></div>
</td></tr></table></body></html>`,
    };
}

async function buildMessage(winner: Winner, to: string): Promise<MailMessage> {
    const { pdf, image } = await certificateFiles(winner);
    const email = certificateEmail(winner, Boolean(image));
    const attachments: NonNullable<MailMessage["attachments"]> = [
        { filename: "shourya-logo.png", content: fs.readFileSync(path.join(PUBLIC_DIR, "shourya-logo-gold.png")), cid: "shourya-logo", contentType: "image/png" },
        { filename: "mvsr-logo.png", content: fs.readFileSync(path.join(PUBLIC_DIR, "mvsr-logo.png")), cid: "mvsr-logo", contentType: "image/png" },
        { filename: pdfName(winner), content: pdf, contentType: "application/pdf" },
    ];
    if (image) attachments.push({ filename: "certificate-preview", content: image.content, cid: "certificate", contentType: image.contentType });
    return { to, ...email, attachments };
}

// The email as a standalone HTML file, with the inline images embedded, to open in a browser.
function previewHtml(message: MailMessage) {
    let html = message.html;
    for (const a of message.attachments ?? []) {
        if (a.cid) html = html.replaceAll(`cid:${a.cid}`, `data:${a.contentType};base64,${a.content.toString("base64")}`);
    }
    return html;
}

function option(name: string) {
    const i = process.argv.indexOf(name);
    return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
    const csvArg = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !["--env", "--test", "--only"].includes(all[i - 1]));
    if (!csvArg) {
        console.error("Usage: bun run certificates -- <winners.csv> [--test you@gmail.com | --send] [--only <email>] [--env .env.production]");
        process.exit(1);
    }
    const csvFile = path.resolve(csvArg);
    const testTo = option("--test");
    const send = process.argv.includes("--send");
    if (testTo && send) throw new Error("Use either --test or --send, not both");
    const only = option("--only")?.toLowerCase();
    dotenv.config({ path: path.resolve(option("--env") ?? ".env.production"), quiet: true });

    const winners = readWinners(csvFile).filter((w) => !only || w.email.toLowerCase() === only);
    if (winners.length === 0) throw new Error(only ? `No winner with email ${only}` : "No winners in the file");

    const logFile = `${csvFile}.sent.log`;
    const key = (w: Winner) => `${w.email.toLowerCase()}|${w.event}|${w.position}`;
    const sent = new Set(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean) : []);

    if (!testTo && !send) {
        const outDir = path.join(path.dirname(csvFile), "certificate-previews");
        fs.mkdirSync(outDir, { recursive: true });
        for (const w of winners) {
            const file = path.join(outDir, pdfName(w).replace(/\.pdf$/, ".html"));
            fs.writeFileSync(file, previewHtml(await buildMessage(w, w.email)));
            console.log(`${sent.has(key(w)) ? "already sent  " : "would send    "}${w.email}  ${w.position}, ${w.event}  → ${file}`);
        }
        console.log(`\nPreview only, nothing sent. Open the HTML files above, then use --test you@gmail.com or --send.`);
        return;
    }

    if (!mailConfigured()) throw new Error("Email isn't configured: set the GMAIL_* or SMTP_* settings (see --env)");
    let delivered = 0;
    let failed = 0;
    for (const w of winners) {
        if (send && sent.has(key(w))) {
            console.log(`skip (already sent)  ${w.email}`);
            continue;
        }
        const to = testTo ?? w.email;
        try {
            await sendMail(await buildMessage(w, to));
            if (send) fs.appendFileSync(logFile, `${key(w)}\n`);
            delivered++;
            console.log(`sent  ${to}  (${w.name}: ${w.position}, ${w.event})`);
        } catch (error) {
            failed++;
            console.error(`FAILED  ${to}  (${w.name}): ${error instanceof Error ? error.message : error}`);
        }
        await new Promise((r) => setTimeout(r, SEND_GAP_MS));
    }
    console.log(`\n${delivered} sent, ${failed} failed${testTo ? ` (test mode: all went to ${testTo})` : ""}.`);
    if (failed) process.exitCode = 1;
}

if (import.meta.main) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
