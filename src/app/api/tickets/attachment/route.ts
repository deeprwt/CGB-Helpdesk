import { NextResponse } from "next/server"
import { jsonError, requireActor, staffCoversTicket, UUID_RE } from "@/lib/ticket-server"

export const runtime = "nodejs"

/**
 * GET /api/tickets/attachment?id=<attachment id>
 *
 * A short-lived link to one file on a ticket, for whoever may see the ticket:
 * its requester, or the IT team of its tenant.
 */
export async function GET(req: Request) {
  try {
    const ctx = await requireActor(req)
    if (ctx instanceof Response) return ctx
    const { db, me } = ctx

    const id = new URL(req.url).searchParams.get("id") ?? ""
    if (!UUID_RE.test(id)) return jsonError("Missing attachment id", 400)

    const { data: file } = await db
      .from("ticket_attachments")
      .select("file_name, file_path, ticket_id")
      .eq("id", id)
      .maybeSingle()
    if (!file) return jsonError("File not found", 404)

    const { data: ticket } = await db
      .from("tickets")
      .select("tenant_id, requester_id")
      .eq("id", file.ticket_id)
      .maybeSingle()
    if (!ticket || (ticket.requester_id !== me.id && !staffCoversTicket(me, ticket))) {
      return jsonError("File not found", 404)
    }

    const { data: signed, error } = await db.storage
      .from("ticket-attachments")
      .createSignedUrl(file.file_path, 60, { download: file.file_name })
    if (error || !signed) throw error ?? new Error("No link")
    return NextResponse.json({ url: signed.signedUrl })
  } catch (err) {
    console.error("Attachment link failed:", err)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
