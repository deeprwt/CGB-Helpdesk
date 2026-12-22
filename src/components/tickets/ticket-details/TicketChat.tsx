"use client"

import * as React from "react"
import { supabase } from "@/lib/supabaseClient"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { StatusBadge, type BadgeTone } from "@/components/common/status-badge"
import { EmptyState } from "@/components/common/empty-state"
import {
  Send,
  Paperclip,
  ChevronDown,
  History,
  Lock,
  MessageSquare,
  Users,
  FileText,
  UserPlus,
  X,
} from "lucide-react"
import { cn } from "@/lib/utils"
import type { ActivityItem } from "./TicketActivityTrail"

/* -----------------------------------
   Types
----------------------------------- */
type Profile = {
  id: string
  name: string
  avatar_url: string | null
  role: "user" | "engineer"
}

type Message = {
  id: string
  message: string
  sender_id: string
  sender_role: "user" | "engineer"
  created_at: string
}

/** A file kept on the ticket under one message */
export type ChatAttachment = { id: string; file_name: string; file_size: number }

/** What a message carries besides its text */
export type SendExtras = {
  files: File[]
  /** Email addresses copied on the message */
  cc: string[]
  /** "task": send it, then close the ticket with it */
  kind: "conversation" | "task"
}

const MAX_FILES = 5
const ACCEPT =
  ".pdf,.png,.jpg,.jpeg,.gif,.webp,.txt,.csv,.zip,.doc,.docx,.xls,.xlsx,.msg,.eml"

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

type Props = {
  ticketId: string
  /** Display reference, e.g. INC0001012 */
  ticketRef?: string
  ticketSubject?: string
  messages: Message[]
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>
  currentUser: Profile
  otherUser: Profile
  /** Save the message; `onlineUserIds` are the people viewing this ticket now. Return false if it failed. */
  onSend: (message: string, onlineUserIds: string[], extras: SendExtras) => Promise<boolean | void>
  activityItems?: ActivityItem[]
  /** Show the conversation without the message box (people not working on the ticket) */
  readOnly?: boolean
  readOnlyMessage?: React.ReactNode
  /** Everyone who wrote on the ticket, by user id, so each message shows its real sender */
  participants?: Record<string, Profile>
  /** Files under each message, by message id */
  attachmentsByMessage?: Record<string, ChatAttachment[]>
  /** Open (download) one file */
  onOpenAttachment?: (attachment: ChatAttachment) => void
  /** Whether "Task (send and close)" may be chosen: the engineer who can close the ticket */
  canFinish?: boolean
}

/* -----------------------------------
   Helpers
----------------------------------- */
function formatTime(dateStr: string) {
  return new Date(dateStr).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  })
}

function formatDateLabel(dateStr: string) {
  const d = new Date(dateStr)
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)

  if (d.toDateString() === today.toDateString()) return "Today"
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday"
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  })
}

const ACTIVITY_TONE: Record<string, BadgeTone> = {
  done: "green",
  closed: "emerald",
  processing: "blue",
  hold: "orange",
  pending: "gray",
}

/* -----------------------------------
   Component
----------------------------------- */
export default function TicketChat({
  ticketId,
  ticketRef,
  messages,
  setMessages,
  currentUser,
  otherUser,
  onSend,
  activityItems = [],
  readOnly = false,
  readOnlyMessage,
  participants,
  attachmentsByMessage,
  onOpenAttachment,
  canFinish = false,
}: Props) {
  const [text, setText] = React.useState("")
  const [kind, setKind] = React.useState<SendExtras["kind"]>("conversation")
  const [files, setFiles] = React.useState<File[]>([])
  const [showCc, setShowCc] = React.useState(false)
  const [cc, setCc] = React.useState("")
  const [sending, setSending] = React.useState(false)
  const [fileError, setFileError] = React.useState<string | null>(null)
  const pickerRef = React.useRef<HTMLInputElement>(null)
  const [onlineUsers, setOnlineUsers] = React.useState<string[]>([])
  const [showActivity, setShowActivity] = React.useState(false)
  const bottomRef = React.useRef<HTMLDivElement>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)

  /* ── Realtime: Messages ─────────── */
  React.useEffect(() => {
    const channel = supabase
      .channel(`ticket-chat-${ticketId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "ticket_messages",
          filter: `ticket_id=eq.${ticketId}`,
        },
        (payload) => {
          setMessages((prev) => [...prev, payload.new as Message])
        }
      )
      .subscribe()

    return () => { supabase.removeChannel(channel) }
  }, [ticketId, setMessages])

  /* ── Presence ───────────────────── */
  React.useEffect(() => {
    const presenceChannel = supabase.channel(
      `presence-ticket-${ticketId}`,
      { config: { presence: { key: currentUser.id } } }
    )

    presenceChannel
      .on("presence", { event: "sync" }, () => {
        const state = presenceChannel.presenceState()
        setOnlineUsers(Object.keys(state))
      })
      .subscribe(async (status) => {
        if (status === "SUBSCRIBED") {
          await presenceChannel.track({
            user_id: currentUser.id,
            role: currentUser.role,
          })
        }
      })

    return () => { supabase.removeChannel(presenceChannel) }
  }, [ticketId, currentUser])

  /* ── Auto-scroll ────────────────── */
  React.useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages])

  const isOtherOnline = onlineUsers.includes(otherUser.id)

  const addFiles = (picked: File[]) => {
    const next = [...files, ...picked]
    setFileError(next.length > MAX_FILES ? `Attach at most ${MAX_FILES} files.` : null)
    setFiles(next.slice(0, MAX_FILES))
  }

  const handleSend = async () => {
    if (readOnly || sending || !text.trim()) return
    const msg = text
    const extras: SendExtras = {
      files,
      cc: showCc ? cc.split(/[\s,;]+/).filter(Boolean) : [],
      kind: canFinish ? kind : "conversation",
    }
    setText("")
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto"
    }
    // The server saves the message and notifies the other side (requester <->
    // current assignee) unless they are viewing this ticket right now.
    setSending(true)
    const sent = await onSend(msg, onlineUsers, extras)
    setSending(false)
    if (sent === false) {
      setText((current) => current || msg) // keep the text so it isn't lost
      return
    }
    setFiles([])
    setCc("")
    setShowCc(false)
    setKind("conversation")
    setFileError(null)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  /* ── Group messages by date ─────── */
  const messagesByDate = React.useMemo(() => {
    const groups: { date: string; messages: Message[] }[] = []
    for (const msg of messages) {
      const label = formatDateLabel(msg.created_at)
      const last = groups[groups.length - 1]
      if (!last || last.date !== label) {
        groups.push({ date: label, messages: [msg] })
      } else {
        last.messages.push(msg)
      }
    }
    return groups
  }, [messages])

  /* Filter activity items worth showing */
  const visibleActivity = activityItems.filter(
    (a) => a.status !== "pending"
  )

  return (
    <Card className="h-[640px] gap-0 overflow-hidden py-0 xl:h-[760px]">

      {/* ── Header ─────────────────────── */}
      <CardHeader className="border-b border-gray-100 py-4 dark:border-white/10 [.border-b]:pb-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="relative shrink-0">
            <Avatar className="h-10 w-10">
              <AvatarImage src={otherUser.avatar_url ?? undefined} />
              <AvatarFallback className="bg-gradient-to-br from-sky-500 to-brand-500 text-sm font-semibold text-white">
                {otherUser.name[0]?.toUpperCase()}
              </AvatarFallback>
            </Avatar>
            <span
              className={cn(
                "absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full border-2 border-white dark:border-gray-900",
                isOtherOnline ? "bg-emerald-500" : "bg-gray-300 dark:bg-gray-600"
              )}
            />
          </div>
          <div className="min-w-0">
            <CardTitle className="truncate text-base font-semibold text-gray-900 dark:text-white">
              Conversation
              {ticketRef && (
                <span className="ml-2 font-mono text-xs font-medium text-gray-400 dark:text-gray-500">
                  {ticketRef}
                </span>
              )}
            </CardTitle>
            <CardDescription className="mt-1 flex items-center gap-1.5 truncate text-xs text-gray-500 dark:text-gray-400">
              <span className="truncate">{otherUser.name}</span>
              <span aria-hidden>·</span>
              <span
                className={cn(
                  "font-medium",
                  isOtherOnline ? "text-emerald-600 dark:text-emerald-400" : "text-gray-500 dark:text-gray-400"
                )}
              >
                {isOtherOnline ? "Online" : "Offline"}
              </span>
            </CardDescription>
          </div>
        </div>
        <CardAction className="flex items-center gap-2 self-center">
          <StatusBadge tone={onlineUsers.length > 1 ? "emerald" : "gray"} className="hidden sm:inline-flex">
            <Users className="h-3 w-3" />
            {onlineUsers.length} online
          </StatusBadge>
          <StatusBadge tone="indigo">
            <MessageSquare className="h-3 w-3" />
            {messages.length}
          </StatusBadge>
        </CardAction>
      </CardHeader>

      {/* ── Activity Log (collapsible) ── */}
      {visibleActivity.length > 0 && (
        <Collapsible
          open={showActivity}
          onOpenChange={setShowActivity}
          className="border-b border-gray-100 px-6 py-2 dark:border-white/10"
        >
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-between px-2 text-xs font-semibold text-gray-500 hover:bg-gray-50 dark:text-gray-400 dark:hover:bg-white/5"
            >
              <span className="flex items-center gap-2">
                <History className="h-3.5 w-3.5" />
                Activity Log · {visibleActivity.length} events
              </span>
              <ChevronDown
                className={cn(
                  "h-3.5 w-3.5 transition-transform",
                  showActivity && "rotate-180"
                )}
              />
            </Button>
          </CollapsibleTrigger>

          <CollapsibleContent>
            <div className="mt-1 mb-1 max-h-48 divide-y divide-gray-100 overflow-y-auto rounded-xl border border-gray-100 bg-gray-50/60 dark:divide-white/5 dark:border-white/10 dark:bg-white/[0.03]">
              {visibleActivity.map((item, i) => (
                <div key={i} className="flex items-center gap-2.5 px-3 py-2">
                  <StatusBadge
                    tone={ACTIVITY_TONE[item.status] ?? "gray"}
                    className="shrink-0 text-[10px] font-semibold uppercase tracking-wide"
                  >
                    {item.status === "processing" ? "active" : item.status}
                  </StatusBadge>
                  <span className="truncate text-xs font-medium text-gray-700 dark:text-gray-300">
                    {item.label}
                  </span>
                  {item.date && (
                    <span className="ml-auto shrink-0 text-[10px] text-gray-400">
                      {item.date}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}

      {/* ── Messages ───────────────────── */}
      <CardContent className="relative min-h-0 flex-1 px-0">
        <ScrollArea className="absolute inset-0">
          <div className="px-6 py-4">

            {messages.length === 0 && (
              <EmptyState
                icon={MessageSquare}
                title="No messages yet."
                description="Start the conversation below."
                className="py-16"
              />
            )}

            {messagesByDate.map(({ date, messages: dayMessages }) => (
              <div key={date}>

                {/* Date divider */}
                <div className="my-4 flex items-center gap-3">
                  <Separator className="flex-1 bg-gray-100 dark:bg-white/10" />
                  <span className="shrink-0 rounded-full bg-gray-100 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-gray-500 dark:bg-white/5 dark:text-gray-400">
                    {date}
                  </span>
                  <Separator className="flex-1 bg-gray-100 dark:bg-white/10" />
                </div>

                {dayMessages.map((msg, idx) => {
                  const isMine = msg.sender_id === currentUser.id
                  const profile: Profile = isMine
                    ? currentUser
                    : participants?.[msg.sender_id] ??
                      (msg.sender_id === otherUser.id
                        ? otherUser
                        : {
                            id: msg.sender_id,
                            name: msg.sender_role === "engineer" ? "Support Engineer" : "Requester",
                            avatar_url: null,
                            role: msg.sender_role,
                          })
                  const prevMsg = dayMessages[idx - 1]
                  const nextMsg = dayMessages[idx + 1]
                  const isFirstInGroup =
                    !prevMsg || prevMsg.sender_id !== msg.sender_id
                  const isLastInGroup =
                    !nextMsg || nextMsg.sender_id !== msg.sender_id

                  return (
                    <div
                      key={msg.id}
                      className={cn(
                        "flex items-end gap-2.5",
                        isMine ? "flex-row-reverse" : "flex-row",
                        isFirstInGroup ? "mt-4" : "mt-1"
                      )}
                    >
                      {/* Avatar — only shown on last bubble in group */}
                      <div className="h-8 w-8 shrink-0">
                        {isLastInGroup ? (
                          <Avatar className="h-8 w-8">
                            <AvatarImage src={profile.avatar_url ?? undefined} />
                            <AvatarFallback
                              className={cn(
                                "bg-gradient-to-br text-xs font-semibold text-white",
                                isMine
                                  ? "from-brand-500 to-brand-600"
                                  : "from-sky-500 to-brand-500"
                              )}
                            >
                              {profile.name[0]?.toUpperCase()}
                            </AvatarFallback>
                          </Avatar>
                        ) : null}
                      </div>

                      {/* Bubble + metadata */}
                      <div
                        className={cn(
                          "flex max-w-[78%] flex-col sm:max-w-[70%]",
                          isMine ? "items-end" : "items-start"
                        )}
                      >
                        {isFirstInGroup && (
                          <span className="mb-1 px-1 text-[11px] font-semibold text-gray-500 dark:text-gray-400">
                            {profile.name}
                          </span>
                        )}

                        <div
                          className={cn(
                            "whitespace-pre-wrap break-words px-4 py-2.5 text-sm leading-relaxed shadow-sm",
                            isMine
                              ? "rounded-2xl rounded-br-md bg-brand-500 text-white"
                              : "rounded-2xl rounded-bl-md bg-gray-100 text-gray-800 dark:bg-white/5 dark:text-gray-100"
                          )}
                        >
                          {msg.message}
                        </div>

                        {(attachmentsByMessage?.[msg.id] ?? []).length > 0 && (
                          <div className={cn("mt-1.5 flex flex-wrap gap-1.5", isMine ? "justify-end" : "justify-start")}>
                            {attachmentsByMessage![msg.id].map((file) => (
                              <Button
                                key={file.id}
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-7 max-w-[16rem] gap-1.5 rounded-lg px-2 text-xs"
                                onClick={() => onOpenAttachment?.(file)}
                                title={`Download ${file.file_name}`}
                              >
                                <Paperclip className="h-3 w-3 shrink-0" />
                                <span className="truncate">{file.file_name}</span>
                                <span className="shrink-0 text-gray-400">{formatBytes(file.file_size)}</span>
                              </Button>
                            ))}
                          </div>
                        )}

                        {isLastInGroup && (
                          <span className="mt-1 px-1 text-[10px] text-gray-400 dark:text-gray-500">
                            {formatTime(msg.created_at)}
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            ))}

            <div ref={bottomRef} />
          </div>
        </ScrollArea>
      </CardContent>

      {/* ── Input ──────────────────────── */}
      {readOnly ? (
        <CardFooter className="border-t border-gray-100 py-4 dark:border-white/10 [.border-t]:pt-4">
          <div className="flex w-full items-center gap-2 rounded-2xl border border-dashed border-gray-200 bg-gray-50/70 px-4 py-3 text-xs text-gray-500 dark:border-white/10 dark:bg-white/[0.03] dark:text-gray-400">
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span>{readOnlyMessage ?? "You can read this conversation but not reply."}</span>
          </div>
        </CardFooter>
      ) : (
      <CardFooter className="flex-col items-stretch gap-1.5 border-t border-gray-100 py-4 dark:border-white/10 [.border-t]:pt-4">
        <Select
          value={kind}
          disabled={sending}
          onValueChange={(value) => setKind(value === "task" ? "task" : "conversation")}
        >
          <SelectTrigger aria-label="Type of message" className="mb-1 h-9 w-full rounded-xl sm:w-64">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="conversation">Conversation</SelectItem>
            <SelectItem value="task" disabled={!canFinish}>
              Task (send and close ticket)
            </SelectItem>
          </SelectContent>
        </Select>

        {files.length > 0 && (
          <ul className="mb-1 grid gap-1.5">
            {files.map((file, index) => (
              <li
                key={`${file.name}-${index}`}
                className="flex items-center gap-2 rounded-xl border border-gray-200 py-1 pr-1 pl-3 text-xs dark:border-white/10"
              >
                <FileText className="h-3.5 w-3.5 shrink-0 text-gray-400" />
                <span className="min-w-0 truncate">{file.name}</span>
                <span className="shrink-0 text-gray-400 tabular-nums">{formatBytes(file.size)}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="ml-auto h-6 w-6"
                  aria-label={`Remove ${file.name}`}
                  disabled={sending}
                  onClick={() => setFiles(files.filter((_, at) => at !== index))}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}

        {showCc && (
          <Input
            aria-label="CC"
            value={cc}
            disabled={sending}
            onChange={(e) => setCc(e.target.value)}
            placeholder="CC: name@company.com, another@company.com"
            className="mb-1 h-9 rounded-xl text-sm"
          />
        )}

        {fileError && <p className="px-1 text-xs text-red-600 dark:text-red-400">{fileError}</p>}

        <input
          ref={pickerRef}
          type="file"
          multiple
          accept={ACCEPT}
          className="hidden"
          aria-label="Upload files"
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []))
            // So the same file can be chosen again after it is removed
            e.target.value = ""
          }}
        />

        <div className="flex items-end gap-2 rounded-2xl border border-gray-200 bg-gray-50/70 p-2 transition-colors focus-within:border-brand-300 focus-within:ring-[3px] focus-within:ring-brand-500/10 dark:border-white/10 dark:bg-white/[0.03] dark:focus-within:border-brand-500/40">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="shrink-0 rounded-xl text-gray-500 hover:bg-gray-100 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-white/10 dark:hover:text-gray-200"
                aria-label="Upload files"
                disabled={sending || files.length >= MAX_FILES}
                onClick={() => pickerRef.current?.click()}
              >
                <Paperclip className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Upload files (up to {MAX_FILES})</TooltipContent>
          </Tooltip>

          <Textarea
            ref={textareaRef}
            rows={1}
            placeholder="Type a message…"
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              e.target.style.height = "auto"
              e.target.style.height =
                Math.min(e.target.scrollHeight, 120) + "px"
            }}
            onKeyDown={handleKeyDown}
            className="max-h-[120px] min-h-9 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-1 py-2 text-sm leading-relaxed shadow-none focus-visible:ring-0 dark:bg-transparent"
          />

          <Button
            type="button"
            size="icon"
            onClick={handleSend}
            disabled={!text.trim() || sending}
            className="shrink-0 rounded-xl hover:translate-y-0"
            aria-label="Send message"
          >
            <Send className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex items-center gap-2 px-1">
          {!showCc && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 px-2 text-xs text-gray-500"
              disabled={sending}
              onClick={() => setShowCc(true)}
            >
              <UserPlus className="h-3.5 w-3.5" /> Add CC
            </Button>
          )}
          <p className="ml-auto text-[10px] text-gray-400 select-none dark:text-gray-500">
            {kind === "task" ? "Enter sends and closes the ticket" : "Enter to send"} · Shift+Enter for new line
          </p>
        </div>
      </CardFooter>
      )}
    </Card>
  )
}
