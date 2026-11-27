import { NextResponse } from "next/server";
import { createUser, getUserByEmail, isUniqueViolation, q1 } from "@/lib/db";
import { rateLimit, tooMany } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * One-time superadmin bootstrap. The seed helper in lib/db.ts is never
 * called at runtime, so a fresh database has no way to gain its first
 * superadmin — this endpoint closes that gap.
 *
 * POST /api/admin/setup { token, name, email, password }
 *   - `token` must equal the SETUP_TOKEN env var (set it in Vercel, redeploy,
 *     use once, then delete it).
 *   - Refuses (403) once any superadmin already exists, so the endpoint is
 *     useless to an attacker after bootstrap.
 *
 * GET /api/admin/setup -> { needsSetup: boolean } (no token required; only
 * reveals whether a superadmin exists yet).
 */
async function superadminExists(): Promise<boolean> {
  const row = await q1<{ c: string }>("SELECT COUNT(*) AS c FROM users WHERE role = 'superadmin'");
  return Number(row?.c ?? 0) > 0;
}

export async function GET() {
  try {
    return NextResponse.json({ needsSetup: !(await superadminExists()) });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const rl = rateLimit(req, "admin-setup", 5, 600000);
  if (!rl.ok) return tooMany(rl.retryAfter);

  const setupToken = process.env.SETUP_TOKEN;
  if (!setupToken) {
    return NextResponse.json(
      { error: "Setup is disabled. Set the SETUP_TOKEN env var to enable one-time bootstrap." },
      { status: 403 }
    );
  }

  let body: { token?: string; name?: string; email?: string; password?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (!body.token || body.token !== setupToken) {
    return NextResponse.json({ error: "Invalid setup token" }, { status: 403 });
  }

  try {
    if (await superadminExists()) {
      return NextResponse.json({ error: "A superadmin already exists. Setup is closed." }, { status: 403 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }

  const name = body.name?.trim();
  const email = body.email?.trim().toLowerCase();
  const password = body.password ?? "";
  if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: "Enter a valid name and email address" }, { status: 400 });
  }
  if (password.length < 8) {
    return NextResponse.json({ error: "Password must be at least 8 characters" }, { status: 400 });
  }

  // Reuse an existing login if the email is already registered (promote it);
  // otherwise create a verified superadmin.
  const existing = await getUserByEmail(email).catch(() => undefined);
  if (existing) {
    const { qe } = await import("@/lib/db");
    await qe("UPDATE users SET role = 'superadmin', verified = 1 WHERE id = ?", existing.id);
    return NextResponse.json({ ok: true, promoted: true, email });
  }

  try {
    const user = await createUser({ name, email, password, role: "superadmin", verified: 1 });
    return NextResponse.json({ ok: true, created: true, email: user.email }, { status: 201 });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return NextResponse.json({ error: "That email was just registered. Try promoting it or use another." }, { status: 409 });
    }
    throw err;
  }
}
