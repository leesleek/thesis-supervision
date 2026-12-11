// 석사논문 지도 시스템 - 이메일 발송 (Supabase Edge Function)
// DB의 email_outbox 대기열에서 메일을 가져와 Gmail SMTP로 보냅니다.
// 호출처: DB 트리거/예약작업(pg_net). 외부 입력은 받지 않고 대기열만 비우므로 verify_jwt=false 로 배포합니다.
// 필요한 비밀값: GMAIL_USER (발신 지메일 주소), GMAIL_APP_PASSWORD (구글 앱 비밀번호)
import { createClient } from "jsr:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GMAIL_USER = Deno.env.get("GMAIL_USER") ?? "";
const GMAIL_APP_PASSWORD = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
const APP_URL = (Deno.env.get("APP_URL") ?? "https://thesis-supervision.onrender.com").replace(/\/$/, "");

const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function html(subject: string, body: string) {
  const paras = body.split("\n").map((l) => (l.trim() ? `<p style="margin:6px 0">${esc(l)}</p>` : "<br>")).join("");
  return `<div style="font-family:'Malgun Gothic','Apple SD Gothic Neo',sans-serif;max-width:560px;margin:0 auto;color:#1f2433">
  <div style="background:#4a56c4;color:#fff;padding:14px 18px;border-radius:10px 10px 0 0;font-weight:bold">석사논문 지도 시스템</div>
  <div style="border:1px solid #e3e6ee;border-top:0;padding:18px;border-radius:0 0 10px 10px">
    <h3 style="margin:0 0 10px">${esc(subject.replace(/^\[논문지도\]\s*/, ""))}</h3>${paras}
    <p style="margin:18px 0"><a href="${APP_URL}" style="background:#4a56c4;color:#fff;text-decoration:none;padding:9px 16px;border-radius:6px">앱 열기</a></p>
    <p style="color:#6b7285;font-size:12px;margin:0">자동 발송된 메일입니다. 논문 파일이나 메시지 내용은 메일에 포함하지 않습니다.</p>
  </div></div>`;
}

Deno.serve(async () => {
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD) {
    await admin.from("email_outbox").update({ last_error: "발송 계정이 설정되지 않았습니다 (GMAIL_USER / GMAIL_APP_PASSWORD)" })
      .is("sent_at", null).lt("attempts", 5);
    return json({ error: "GMAIL_USER / GMAIL_APP_PASSWORD 미설정" }, 500);
  }
  const { data: rows, error } = await admin.rpc("claim_emails", { p_limit: 20 });
  if (error) return json({ error: error.message }, 500);
  if (!rows?.length) return json({ sent: 0, failed: 0 });

  // 구글 SMTP: Edge Functions에서는 465(암호화 연결) 포트를 사용합니다.
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com", port: 465, secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  });
  let sent = 0, failed = 0;
  for (const m of rows as any[]) {
    try {
      await transporter.sendMail({
        from: `"석사논문 지도 시스템" <${GMAIL_USER}>`,
        to: m.to_email,
        subject: m.subject,
        text: `${m.body}\n\n앱 열기: ${APP_URL}\n\n(자동 발송된 메일입니다.)`,
        html: html(m.subject, m.body),
      });
      await admin.from("email_outbox").update({ sent_at: new Date().toISOString(), last_error: null }).eq("id", m.id);
      sent++;
    } catch (e) {
      await admin.from("email_outbox").update({ last_error: String((e as Error).message).slice(0, 300) }).eq("id", m.id);
      failed++;
    }
  }
  transporter.close();
  return json({ sent, failed });
});
