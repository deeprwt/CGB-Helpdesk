import { NextResponse, after } from "next/server"
import { randomUUID } from "crypto"
import { jsonError, requireActor } from "@/lib/ticket-server"
import { ticketPermissions } from "@/lib/ticket-access"
import { sendTicketEmail } from "@/lib/email"

export const runtime = "nodejs"

const MAX_FILES = 5
const MAX_FILE_BYTES = 10 * 1024 * 1024
/** Together, what one email can carry (mail servers commonly refuse 25 MB). */
const MAX_TOTAL_BYTES = 15 * 1024 * 1024
const MAX_CC = 10
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/
const ALLOWED_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp",
  "application/pdf", "text/plain", "text/csv",
  "application/zip", "application/x-zip-compressed",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-outlook", "message/rfc822",
])

/** File name safe to put in a storage key. */
function safeName(name: string) {
  const cleaned = name.normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/^\.+/, "")
  return (cleaned || "file").slice(-120)
}

type Incoming = { ticketId?: string; text: string; online: Set<string>; cc: string[]; files: File[] }

/** JSON (the plain chat) or a multipart form (with files and people copied). */
async function readBody(req: Request): Promise<Incoming> {
  const strings = (values: unknown[]) => values.filter((v): v is string => typeof v === "string")
  if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
    const form = await req.formData()
    return {
      ticketId: form.get("ticket_id")?.toString(),
      text: (form.get("message")?.toString() ?? "").trim().slice(0, 4000),
      online: new Set(strings(form.getAll("online_user_ids"))),
      cc: strings(form.getAll("cc")),
      files: form.getAll("files").filter((v): v is File => typeof v === "object" && v !== null && "arrayBuffer" in v),
    }
  }
  const body = await req.json().catch(() => ({}))
  return {
    ticketId: body.ticket_id,
    text: typeof body.message === "string" ? body.message.trim().slice(0, 4000) : "",
    online: new Set(Array.isArray(body.online_user_ids) ? strings(body.online_user_ids) : []),
    cc: [],
    files: [],
  }
}

/**
 * POST /api/tickets/message
 *   JSON { ticket_id, message, online_user_ids? }
 *   or multipart: ticket_id, message, online_user_ids*, cc*, files*
 *
 * Writes in a ticket's conversation. The requester, the engineer the ticket is
 * assigned to RIGHT NOW, and an admin of its tenant may write. The other side
 * of the conversation (requester <-> current assignee, never the sender) gets a
 * web notification and an email, unless they are viewing the ticket at that
 * moment (`online_user_ids`, from the chat's presence channel). People copied
 * (`cc`) always get the email; files go with every email and are kept on the
 * ticket, under the message.
 */
export async function POST(req: Request) {
  try {
    const ctx = await requireActor(req)
    if (ctx instanceof Response) return ctx
    const { db, me } = ctx

    const { ticketId, text, online, cc: rawCc, files } = await readBody(req)

    if (!ticketId) return jsonError("Missing ticket_id", 400)
    if (!text) return jsonError("Write a message first", 400)

    const cc = [...new Set(rawCc.map((a) => a.trim().toLowerCase()).filter(Boolean))]
    if (cc.length > MAX_CC) return jsonError(`Copy at most ${MAX_CC} people`, 400)
    const badCc = cc.find((a) => !EMAIL_RE.test(a))
    if (badCc) return jsonError(`"${badCc}" is not an email address`, 400)
    if (files.length > MAX_FILES) return jsonError(`Attach at most ${MAX_FILES} files`, 400)
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) return jsonError(`"${file.name}" is over 10 MB`, 400)
      if (!ALLOWED_TYPES.has(file.type)) return jsonError(`"${file.name}" is not a file type that can be attached`, 400)
    }
    if (files.reduce((sum, f) => sum + f.size, 0) > MAX_TOTAL_BYTES) {
      return jsonError("The files are over 15 MB together, too large to email. Attach fewer.", 400)
    }

    // Fresh read: the assignee may have changed since the sender opened the page
    const { data: ticket } = await db
      .from("tickets")
      .select("id, tenant_id, number, subject, requester_id, assignee, status")
      .eq("id", ticketId)
      .maybeSingle()
    if (!ticket) return jsonError("Ticket not found", 404)

    const can = ticketPermissions(me, ticket)
    if (!can.canWrite) {
      return jsonError(
        ticket.assignee
          ? "Only the requester and the engineer assigned to this ticket can reply."
          : "Acquire this ticket before replying.",
        403
      )
    }

    const stored = cc.length > 0 ? `${text}\n\nCC: ${cc.join(", ")}` : text
    const { data: message, error } = await db
      .from("ticket_messages")
      .insert({
        tenant_id: ticket.tenant_id,
        ticket_id: ticket.id,
        sender_id: me.id,
        sender_role: can.isRequester ? "user" : "engineer",
        message: stored,
      })
      .select("*")
      .single()
    if (error || !message) throw error ?? new Error("Message not saved")

    /* Files: kept on the ticket, under this message (its id is in the path) */
    const attachments: { filename: string; content: Buffer; contentType?: string }[] = []
    const saved: { id: string; file_name: string; file_size: number }[] = []
    const uploaded: string[] = []
    try {
      for (const file of files) {
        const buffer = Buffer.from(await file.arrayBuffer())
        const filePath = `tenants/${ticket.tenant_id}/tickets/${ticket.id}/messages/${message.id}/${randomUUID()}-${safeName(file.name)}`
        const { error: uploadError } = await db.storage
          .from("ticket-attachments")
          .upload(filePath, buffer, { contentType: file.type, upsert: false })
        if (uploadError) throw uploadError
        uploaded.push(filePath)
        const { data: row, error: attachmentError } = await db
          .from("ticket_attachments")
          .insert({
            tenant_id: ticket.tenant_id,
            ticket_id: ticket.id,
            file_name: file.name.slice(0, 255),
            file_path: filePath,
            file_type: file.type,
            file_size: file.size,
          })
          .select("id, file_name, file_size")
          .single()
        if (attachmentError) throw attachmentError
        saved.push(row)
        attachments.push({ filename: file.name.slice(0, 255), content: buffer, contentType: file.type })
      }
    } catch (err) {
      // All or nothing: no message without its files, no file nobody points at
      if (saved.length > 0) await db.from("ticket_attachments").delete().in("id", saved.map((r) => r.id))
      if (uploaded.length > 0) await db.storage.from("ticket-attachments").remove(uploaded)
      await db.from("ticket_messages").delete().eq("id", message.id)
      throw err
    }

    /* The other side hears about it — worked out now, from the current ticket */
    const recipientId: string | null = can.isRequester ? ticket.assignee : ticket.requester_id
    const notifyRecipient = !!recipientId && recipientId !== me.id && !online.has(recipientId)
    if (notifyRecipient || cc.length > 0) {
      const senderName = me.full_name?.trim() || me.email || "Support Team"
      const email = {
        actorName: senderName,
        ticketId: ticket.id,
        ticketNumber: ticket.number ?? null,
        ticketSubject: ticket.subject,
        action: "message" as const,
        comment: text,
        attachments,
      }
      after(async () => {
        try {
          let recipientEmail: string | null = null
          if (notifyRecipient && recipientId) {
            await db.from("notifications").insert({
              tenant_id: ticket.tenant_id,
              user_id: recipientId,
              actor_id: me.id,
              ticket_id: ticket.id,
              type: "message",
              message: `sent you a message on ticket #${ticket.id.slice(0, 8).toUpperCase()}`,
              is_read: false,
            })

            const { data: recipient } = await db
              .from("users")
              .select("email, full_name")
              .eq("id", recipientId)
              .maybeSingle()

            if (recipient?.email) {
              recipientEmail = recipient.email.toLowerCase()
              await sendTicketEmail({
                ...email,
                to: recipient.email,
                cc: cc.filter((a) => a !== recipientEmail),
                recipientName: recipient.full_name?.trim() || "",
                // Requester reads "your ticket"; the engineer reads "ticket #…"
                audience: recipientId === ticket.requester_id ? "requester" : "staff",
              })
            }
          }
          // Copied people get it even when the other side is reading the ticket now
          if (!recipientEmail && cc.length > 0) {
            await sendTicketEmail({ ...email, to: cc[0], cc: cc.slice(1), recipientName: "", audience: "staff" })
          }
        } catch (err) {
          console.error("Message notifications failed:", err)
        }
      })
    }

    return NextResponse.json({ message, attachments: saved })
  } catch (err) {
    console.error("Message send failed:", err)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
