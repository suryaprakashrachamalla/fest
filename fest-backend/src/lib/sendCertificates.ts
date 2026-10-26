// Emails winners (and workshop attendees) their certificate through the SHOURYA'26 Gmail sender (src/lib/mailer.ts).
//
//   bun run certificates -- <winners.csv>                       preview only: writes the emails as HTML files, sends nothing
//   bun run certificates -- <winners.csv> --test you@gmail.com  sends every email to that address instead of the winner
//   bun run certificates -- <winners.csv> --send                sends to the winners
//
// Options: --env <file> (default .env.production, for the GMAIL_* / SMTP_* settings), --only <email> (one winner),
// --font <name> (the font for the name on every certificate, over the font column: montserrat, the default and the
// templates' own font; cinzel, the default for the GitHub workshop; playfair; or script).
//
// winners.csv has a header row with these columns (paths are relative to the CSV's folder):
//   name,email,position,event,template,certificate_name,certificate,preview
//   Jaisika Pradhan,jaisika@example.com,1st Place,VYOM 24-Hour Hackathon (AI/ML Track),hackathon-aiml-1st.jpg,,,
// Give each row a template or a certificate:
//  - template: a .jpg/.png certificate for that event and place. The winner's name is written on the name line
//    (whatever name is already there is painted over, so any winner's certificate works as a template).
//    For workshop attendees, set position to Participation: they get the thank-you email instead.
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
const FONT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../assets/fonts");

// Fonts for the name on the certificate (the font column, or --font). scale is the height of the name's capital
// letters compared with the sample name on the template; upper prints the name in capitals.
const FONTS = {
    montserrat: { file: "Montserrat.ttf", family: "Montserrat", upper: true, scale: 1 },
    cinzel: { file: "Cinzel.ttf", family: "Cinzel", upper: true, scale: 1.15 },
    playfair: { file: "PlayfairDisplay.ttf", family: "Playfair Display", upper: false, scale: 1.3 },
    script: { file: "GreatVibes.ttf", family: "Great Vibes", upper: false, scale: 1.9 },
};
type FontName = keyof typeof FONTS;

const NAME_COLOR = "#1f1d1e";

type Winner = {
    name: string;
    email: string;
    position: string;
    event: string;
    template: string;
    certificateName: string;
    font: FontName;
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
            // The GitHub workshop certificates print the name in Cinzel; the rest keep the templates' Montserrat.
            font: (option("--font") || get("font") || (/github/i.test(get("event")) ? "cinzel" : "montserrat")).toLowerCase() as FontName,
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
        if (!(winner.font in FONTS)) throw new Error(`Row ${i + 2}: font must be one of ${Object.keys(FONTS).join(", ")}`);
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
    pdf.setTitle("SHOURYA'26 Certificate");
    return Buffer.from(await pdf.save());
}

// Finds where the name goes on a certificate: the long rule under it, and the name already printed on the rule
// (the sample name on a template, or another winner's), so templates of any layout or size work.
function findNameSlot(data: Uint8ClampedArray, w: number, h: number) {
    const dark = (x: number, y: number) => {
        const i = (y * w + x) * 4;
        return data[i] + data[i + 1] + data[i + 2] < 300;
    };
    // The rule: the first row in the middle of the page with a dark run over 40% of the width.
    let rule: { y: number; left: number; right: number } | undefined;
    for (let y = Math.round(h * 0.35); y < h * 0.8 && !rule; y++) {
        let start = -1;
        for (let x = 0; x <= w; x++) {
            if (x < w && dark(x, y)) {
                if (start < 0) start = x;
            } else {
                if (start >= 0 && x - start > w * 0.4) rule = { y, left: start, right: x - 1 };
                start = -1;
            }
        }
    }
    if (!rule) throw new Error("Couldn't find the name line on the certificate template");
    const { y: ruleY, left, right } = rule;
    const center = (left + right) / 2;
    const maxWidth = (right - left) * 0.95;
    // Ink between the rule's ends, keeping clear of the end diamonds.
    const inset = Math.round(w * 0.03);
    const ink = (y: number) => {
        let l = -1;
        let r = -1;
        for (let x = left + inset; x <= right - inset; x++) {
            if (dark(x, y)) {
                if (l < 0) l = x;
                r = x;
            }
        }
        return l < 0 ? undefined : { l, r };
    };
    // Going up from the rule: blank space, then the printed name, then a gap above it.
    let y = ruleY - 1;
    while (y > ruleY - h * 0.08 && !ink(y)) y--;
    const bottom = y;
    if (!ink(bottom)) {
        // A blank template: put the name a little above the rule.
        return { ruleY, center, maxWidth, baseline: ruleY - Math.round(h * 0.026), capHeight: Math.round(h * 0.025), clear: undefined };
    }
    let top = y;
    let l = w;
    let r = 0;
    for (let gap = 0; y > ruleY - h * 0.15 && gap <= 2; y--) {
        const row = ink(y);
        if (!row) {
            gap++;
            continue;
        }
        gap = 0;
        top = y;
        l = Math.min(l, row.l);
        r = Math.max(r, row.r);
    }
    return { ruleY, center, maxWidth, baseline: bottom + 1, capHeight: bottom - top + 1, clear: { l, r } };
}

// The template with the winner's name written on the name line, as a JPEG.
async function writeName(template: string, name: string, fontName: FontName): Promise<Image> {
    const font = FONTS[fontName];
    if (!GlobalFonts.has(font.family)) GlobalFonts.registerFromPath(path.join(FONT_DIR, font.file), font.family);
    const img = await loadImage(fs.readFileSync(template));
    const { width: w, height: h } = img;
    const canvas = createCanvas(w, h);
    const g = canvas.getContext("2d");
    g.drawImage(img, 0, 0);
    const slot = findNameSlot(g.getImageData(0, 0, w, h).data, w, h);
    const pad = Math.ceil(slot.capHeight * 0.4);
    const top = slot.baseline - slot.capHeight - pad;
    const height = slot.capHeight + pad * 2;
    // Paint over the old name with the paper colour just left of it.
    const paper = g.getImageData(Math.max(0, Math.round((slot.clear?.l ?? slot.center) - pad * 2)), top, 1, 1).data;
    g.fillStyle = `rgb(${paper[0]},${paper[1]},${paper[2]})`;
    if (slot.clear) g.fillRect(slot.clear.l - pad, top, slot.clear.r - slot.clear.l + pad * 2, height);
    const text = font.upper ? name.toUpperCase() : name;
    // Size the font so its capital letters are font.scale times the sample name's.
    g.font = `100px "${font.family}"`;
    let size = (100 * slot.capHeight * font.scale) / g.measureText("H").actualBoundingBoxAscent;
    g.font = `${size}px "${font.family}"`;
    const measured = g.measureText(text).width;
    if (measured > slot.maxWidth) g.font = `${(size *= slot.maxWidth / measured)}px "${font.family}"`;
    // A wider name than the old one needs more of the line cleared.
    const half = Math.min(measured, slot.maxWidth) / 2 + pad;
    g.fillRect(slot.center - half, top, half * 2, height);
    // Keep tails of letters like g and y off the rule.
    const metrics = g.measureText(text);
    const baseline = Math.min(slot.baseline, slot.ruleY - metrics.actualBoundingBoxDescent - slot.capHeight * 0.25);
    g.fillStyle = NAME_COLOR;
    g.textAlign = "center";
    g.textBaseline = "alphabetic";
    g.fillText(text, slot.center, baseline);
    return { content: Buffer.from(await canvas.encode("jpeg", 92)), contentType: "image/jpeg" };
}

async function certificateFiles(winner: Winner) {
    if (winner.template) {
        const image = await writeName(winner.template, winner.certificateName, winner.font);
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

// A position like "Participation" gets the thank-you email for attendees; anything else is a winner.
function isParticipation(winner: Winner) {
    return /participat/i.test(winner.position);
}

export function certificateEmail(winner: Winner, hasPreview: boolean) {
    const h = { name: escapeHtml(winner.name), position: escapeHtml(winner.position), event: escapeHtml(winner.event) };
    const participation = isParticipation(winner);
    const gold = "#f3d27a";
    const serif = "Georgia,'Times New Roman',serif";
    const strong = (value: string) => `<strong style="color:${gold}">${value}</strong>`;
    const preview = hasPreview
        ? `<img src="cid:certificate" width="440" alt="Your certificate" style="display:block;width:100%;max-width:440px;height:auto;margin:0 auto 16px;border:0">`
        : "";
    const copy = participation
        ? {
              subject: `Your Shourya 2026 certificate of participation | ${winner.event}`,
              kicker: "THANK YOU FOR JOINING US",
              headline: "You were part of Shourya.",
              badge: "CERTIFICATE OF PARTICIPATION",
              opening: `Dear ${winner.name}, thank you for attending the ${winner.event} at Shourya 2026. Your curiosity and enthusiasm made the session what it was, and we hope what you learned stays with you and helps you build what comes next.`,
              openingHtml: `Dear ${strong(h.name)}, thank you for attending the ${strong(h.event)} at Shourya 2026. Your curiosity and enthusiasm made the session what it was, and we hope what you learned stays with you and helps you build what comes next.`,
          }
        : {
              subject: `Your Shourya 2026 certificate | ${winner.position}, ${winner.event}`,
              kicker: "CONGRATULATIONS",
              headline: "You made Shourya shine.",
              badge: h.position.toUpperCase(),
              opening: `Congratulations, ${winner.name}! Your ${winner.position} in ${winner.event} at Shourya 2026 was earned with real skill and effort, and the whole organising team is proud of what you achieved.`,
              openingHtml: `Congratulations, ${strong(h.name)}! Your ${strong(h.position)} in ${strong(h.event)} at Shourya 2026 was earned with real skill and effort, and the whole organising team is proud of what you achieved.`,
          };
    return {
        subject: copy.subject,
        text: [
            copy.opening,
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
<div style="font-size:11px;letter-spacing:4px;color:#d9a93f">${copy.kicker}</div>
<h1 style="margin:10px 0 22px;font-family:${serif};font-size:28px;line-height:1.25;font-weight:bold;color:${gold}">${copy.headline}</h1>
</td></tr>
<tr><td style="padding:0 28px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#141016;border:1px solid #8a6d2b">
<tr><td style="padding:20px 16px;text-align:center">
<div style="font-size:${participation ? 18 : 24}px;font-weight:bold;letter-spacing:${participation ? 3 : 5}px;color:${gold}">${copy.badge}</div>
<div style="margin-top:8px;font-size:13px;color:#efe6d2">${h.event}</div>
</td></tr></table>
</td></tr>
<tr><td style="padding:24px 28px 0;font-size:15px;line-height:1.75;color:#e6dfd0">
<p style="margin:0 0 16px">${copy.openingHtml}</p>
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
    const csvArg = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !["--env", "--test", "--only", "--font"].includes(all[i - 1]));
    if (!csvArg) {
        console.error("Usage: bun run certificates -- <winners.csv> [--test you@gmail.com | --send] [--only <email>] [--font montserrat|cinzel|playfair|script] [--env .env.production]");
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
