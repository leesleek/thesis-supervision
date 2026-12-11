// 석사논문 지도 시스템 - 구글 드라이브 동기화 (Supabase Edge Function)
// 권한 범위: drive.file (이 앱이 만든 파일/폴더만 접근)
// 배포 시 verify_jwt=false 로 설정합니다(구글 OAuth 콜백이 JWT 없이 호출되므로).
// 대신 모든 JSON 요청은 아래 caller()에서 직접 로그인 토큰을 검증합니다.
import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CLIENT_ID = Deno.env.get("GOOGLE_DRIVE_CLIENT_ID") ?? "";
const CLIENT_SECRET = Deno.env.get("GOOGLE_DRIVE_CLIENT_SECRET") ?? "";
const APP_URL = (Deno.env.get("APP_URL") ?? "https://thesis-supervision.onrender.com").replace(/\/$/, "");
const BUCKET = "thesis-files";
const ROOT_NAME = "석사논문지도(앱)";
const REDIRECT_URI = `${SUPABASE_URL}/functions/v1/drive-sync/callback`;
const SCOPE = "https://www.googleapis.com/auth/drive.file";
const BATCH = 15; // sync_all 한 번에 처리할 최대 파일 수

const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });

const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

class NotConnected extends Error {}

// ---------- 호출자 확인 ----------
async function caller(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer /i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) return null;
  const { data: p } = await admin.from("profiles").select("role").eq("id", data.user.id).maybeSingle();
  const { data: s } = await admin.from("students").select("id").eq("profile_id", data.user.id).maybeSingle();
  return { id: data.user.id, isProf: p?.role === "professor", studentId: (s?.id as string) ?? null };
}

// ---------- 구글 API ----------
async function settings() {
  const { data } = await admin.from("drive_settings").select("*").eq("id", 1).maybeSingle();
  return data as { refresh_token: string | null; root_folder_id: string | null } | null;
}
async function accessToken(): Promise<string> {
  const st = await settings();
  if (!st?.refresh_token) throw new NotConnected("드라이브가 연결되지 않았습니다");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      refresh_token: st.refresh_token, grant_type: "refresh_token",
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error("구글 토큰 갱신 실패: " + (j.error_description || j.error));
  return j.access_token as string;
}
async function gfetch(token: string, url: string, init: RequestInit = {}) {
  const r = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } });
  if (!r.ok && !(init.method === "DELETE" && r.status === 404)) {
    throw new Error(`드라이브 오류 ${r.status}: ${(await r.text()).slice(0, 300)}`);
  }
  return r;
}
const qs = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const safe = (s: string) => (s || "").replace(/[\/\\]/g, "_").trim() || "_";

async function findOrCreateFolder(token: string, name: string, parentId?: string): Promise<string> {
  const parentQ = parentId ? ` and '${parentId}' in parents` : "";
  const query = `name='${qs(name)}'${parentQ} and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const r = await gfetch(token, `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id)&pageSize=1`);
  const j = await r.json();
  if (j.files?.length) return j.files[0].id as string;
  const c = await gfetch(token, "https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", ...(parentId ? { parents: [parentId] } : {}) }),
  });
  return (await c.json()).id as string;
}
async function uploadFile(token: string, name: string, parentId: string, bytes: Uint8Array): Promise<string> {
  const boundary = "b" + crypto.randomUUID();
  const enc = new TextEncoder();
  const head = enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [parentId] })}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
  const r = await gfetch(token, "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body,
  });
  return (await r.json()).id as string;
}
async function deleteDriveFile(token: string, id: string) {
  await gfetch(token, `https://www.googleapis.com/drive/v3/files/${id}`, { method: "DELETE" });
}

// ---------- 폴더 구조: 루트 / "24 야간 이름" / "01_서론" ----------
async function rootFolder(token: string): Promise<string> {
  const st = await settings();
  if (!st?.root_folder_id) throw new NotConnected("루트 폴더가 없습니다");
  return st.root_folder_id;
}
async function studentFolder(token: string, s: any): Promise<string> {
  if (s.drive_folder_id) return s.drive_folder_id;
  const yy = s.admission_year ? String(s.admission_year).slice(-2) + " " : "";
  const id = await findOrCreateFolder(token, safe(`${yy}${s.track} ${s.name}`), await rootFolder(token));
  await admin.from("students").update({ drive_folder_id: id }).eq("id", s.id);
  s.drive_folder_id = id;
  return id;
}
async function stageFolder(token: string, st: any, sfolder: string): Promise<string> {
  if (st.drive_folder_id) return st.drive_folder_id;
  const id = await findOrCreateFolder(token, safe(`${String(st.ord).padStart(2, "0")}_${st.name}`), sfolder);
  await admin.from("thesis_stages").update({ drive_folder_id: id }).eq("id", st.id);
  st.drive_folder_id = id;
  return id;
}
const stamp = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace(/[-:T]/g, "");

const TABLE: Record<string, string> = { submission: "submissions", feedback: "feedback", resource: "resources" };

// 파일 1개를 드라이브로 복사
async function syncItem(token: string, kind: string, id: string) {
  const table = TABLE[kind];
  const { data: it } = await admin.from(table).select("*").eq("id", id).single();
  if (!it) throw new Error("항목을 찾을 수 없습니다");
  if (!it.storage_path) return "skipped";
  if (it.drive_file_id) return "already";
  try {
    let parent: string, fname: string;
    if (kind === "resource") {
      if (it.student_id) {
        const { data: s } = await admin.from("students").select("*").eq("id", it.student_id).single();
        parent = await findOrCreateFolder(token, "자료실", await studentFolder(token, s));
      } else {
        parent = await findOrCreateFolder(token, "공유자료", await rootFolder(token));
      }
      fname = it.file_name || it.title;
    } else {
      const { data: st } = await admin.from("thesis_stages").select("*").eq("id", it.stage_id).single();
      const { data: s } = await admin.from("students").select("*").eq("id", st.student_id).single();
      parent = await stageFolder(token, st, await studentFolder(token, s));
      fname = kind === "submission" ? `v${it.round}_${it.file_name}` : `교수피드백_${stamp(it.created_at)}_${it.file_name}`;
    }
    const { data: blob, error } = await admin.storage.from(BUCKET).download(it.storage_path);
    if (error || !blob) throw new Error("저장소 파일을 읽지 못했습니다: " + (error?.message ?? ""));
    const fileId = await uploadFile(token, safe(fname), parent, new Uint8Array(await blob.arrayBuffer()));
    await admin.from(table).update({ drive_file_id: fileId, drive_synced_at: new Date().toISOString(), drive_error: null }).eq("id", id);
    return "synced";
  } catch (e) {
    if (!(e instanceof NotConnected)) await admin.from(table).update({ drive_error: String((e as Error).message).slice(0, 300) }).eq("id", id);
    throw e;
  }
}

// ---------- 요청 처리 ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);

  // 구글 OAuth 콜백 (브라우저 이동)
  if (req.method === "GET" && url.pathname.endsWith("/callback")) {
    const back = (q: string) => Response.redirect(`${APP_URL}/?${q}`, 302);
    try {
      const err = url.searchParams.get("error");
      if (err) return back("drive=error&msg=" + encodeURIComponent(err));
      const state = url.searchParams.get("state") || "", code = url.searchParams.get("code") || "";
      const { data: stRow } = await admin.from("drive_oauth_state").select("*").eq("state", state).maybeSingle();
      if (!stRow || new Date(stRow.expires_at) < new Date()) return back("drive=error&msg=" + encodeURIComponent("연결 요청이 만료되었습니다. 다시 시도하세요"));
      await admin.from("drive_oauth_state").delete().eq("state", state);
      const r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT_URI, grant_type: "authorization_code" }),
      });
      const j = await r.json();
      if (!r.ok || !j.refresh_token) return back("drive=error&msg=" + encodeURIComponent(j.error_description || "refresh token을 받지 못했습니다. 구글 계정 설정에서 앱 연결을 해제한 뒤 다시 시도하세요"));
      const token = j.access_token as string;
      // 이미 만든 루트 폴더가 있으면 재사용, 없으면 새로 만든다
      const prev = await settings();
      let root = prev?.root_folder_id ?? null;
      if (root) {
        const chk = await fetch(`https://www.googleapis.com/drive/v3/files/${root}?fields=id,trashed`, { headers: { Authorization: `Bearer ${token}` } });
        const cj = chk.ok ? await chk.json() : null;
        if (!cj || cj.trashed) root = null;
      }
      if (!root) root = await findOrCreateFolder(token, ROOT_NAME);
      await admin.from("drive_settings").upsert({ id: 1, refresh_token: j.refresh_token, root_folder_id: root, connected_by: stRow.user_id, connected_at: new Date().toISOString() });
      return back("drive=connected");
    } catch (e) {
      return back("drive=error&msg=" + encodeURIComponent(String((e as Error).message).slice(0, 200)));
    }
  }

  if (req.method !== "POST") return json({ error: "method" }, 405);
  const me = await caller(req);
  if (!me) return json({ error: "로그인이 필요합니다" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { /* 빈 본문 */ }

  try {
    switch (body.action) {
      case "start": { // 교수: 구글 연결 시작
        if (!me.isProf) return json({ error: "권한이 없습니다" }, 403);
        if (!CLIENT_ID || !CLIENT_SECRET) return json({ error: "서버에 GOOGLE_DRIVE_CLIENT_ID / GOOGLE_DRIVE_CLIENT_SECRET 이 설정되지 않았습니다" }, 500);
        const state = crypto.randomUUID();
        await admin.from("drive_oauth_state").delete().lt("expires_at", new Date().toISOString());
        await admin.from("drive_oauth_state").insert({ state, user_id: me.id, expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString() });
        const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        u.search = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: "code", scope: SCOPE, access_type: "offline", prompt: "consent", state }).toString();
        return json({ url: u.toString() });
      }
      case "sync": { // 파일 1개 동기화 (교수 또는 본인 파일의 학생)
        const table = TABLE[body.kind];
        if (!table) return json({ error: "kind" }, 400);
        if (!me.isProf) {
          const { data: it } = await admin.from(table).select("*").eq("id", body.id).maybeSingle();
          let ok = false;
          if (it && body.kind === "submission") {
            const { data: st } = await admin.from("thesis_stages").select("student_id").eq("id", it.stage_id).maybeSingle();
            ok = !!me.studentId && st?.student_id === me.studentId && it.uploaded_by === me.id;
          } else if (it && body.kind === "resource") {
            ok = it.created_by === me.id;
          }
          if (!ok) return json({ error: "권한이 없습니다" }, 403);
        }
        const token = await accessToken();
        return json({ result: await syncItem(token, body.kind, body.id) });
      }
      case "sync_all": { // 교수: 아직 동기화되지 않은 파일 일괄 동기화
        if (!me.isProf) return json({ error: "권한이 없습니다" }, 403);
        const token = await accessToken();
        let done = 0, failed = 0, left = BATCH;
        const errors: string[] = [];
        for (const kind of ["submission", "feedback", "resource"]) {
          if (left <= 0) break;
          const { data: rows } = await admin.from(TABLE[kind]).select("id").not("storage_path", "is", null).is("drive_file_id", null).order("created_at").limit(left);
          for (const r of rows ?? []) {
            try { await syncItem(token, kind, r.id); done++; } catch (e) { failed++; errors.push(String((e as Error).message).slice(0, 120)); }
            left--;
          }
        }
        const { data: stat } = await admin.rpc("drive_pending_count");
        return json({ done, failed, remaining: stat ?? null, errors: errors.slice(0, 3) });
      }
      case "remove_item": { // 자료실 항목 삭제 전: 드라이브 사본 삭제
        const { data: it } = await admin.from("resources").select("*").eq("id", body.id).maybeSingle();
        if (!it) return json({ result: "none" });
        if (!me.isProf && it.created_by !== me.id) return json({ error: "권한이 없습니다" }, 403);
        if (!it.drive_file_id) return json({ result: "no_drive_copy" });
        const token = await accessToken();
        await deleteDriveFile(token, it.drive_file_id);
        return json({ result: "deleted" });
      }
      case "remove_folder": { // 학생 DB 삭제(보관기간 검사 통과) 후: 그 학생의 드라이브 폴더 통째 삭제
        if (!me.isProf) return json({ error: "권한이 없습니다" }, 403);
        if (!body.folder_id || typeof body.folder_id !== "string") return json({ result: "no_drive_copy" });
        const token = await accessToken();
        await deleteDriveFile(token, body.folder_id);
        return json({ result: "deleted" });
      }
      default:
        return json({ error: "알 수 없는 요청" }, 400);
    }
  } catch (e) {
    if (e instanceof NotConnected) return json({ result: "not_connected" });
    return json({ error: String((e as Error).message) }, 500);
  }
});
