"use client"

import * as React from "react"
import { useEffect, useRef, useState } from "react"
import { AlertTriangle, Copy, KeyRound } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { toastError } from "@/components/ui/toast"
import { ConfirmActionModal } from "@/components/dashboard/modals/confirm-action-modal"

/**
 * Rotate an agent's bearer token: confirm (**tier 1**), then reveal the
 * new token exactly once.
 *
 * Rotation is not reversible — the previous token is revoked on the spot
 * — so it gets the shared `<ConfirmActionModal>` naming the agent and the
 * consequence for anything still connected with the old token.
 *
 * The minted token lives ONLY in this component's `token` state. It is
 * not handed to the parent, written to storage or the URL, or logged,
 * and it is dropped whenever the dialog closes (Done, the X, or the
 * parent flipping `open` to false), so a reopen starts at the confirm
 * step. The reveal step ignores outside clicks: a stray click on the
 * overlay would otherwise destroy the only copy the operator will see.
 */
export function RotateTokenDialog({
  agentId,
  open,
  onOpenChange,
  onConfirmed,
}: {
  agentId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Rotates the token and resolves with the freshly minted one. */
  onConfirmed: (agentId: string) => Promise<string>
}): React.ReactElement {
  const [token, setToken] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  // <ConfirmActionModal> calls `onOpenChange(false)` itself once its
  // `onConfirm` resolves; that close is the hand-over to the reveal step,
  // not a dismissal, so it must not reach the parent.
  const revealingRef = useRef(false)

  useEffect(() => {
    if (!open) {
      revealingRef.current = false
      setToken(null)
      setCopied(false)
    }
  }, [open])

  const copyToken = async () => {
    if (!token) return
    try {
      await navigator.clipboard.writeText(token)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // navigator.clipboard can fail on insecure origins; the token stays
      // selectable in the code block below, so the operator isn't stuck.
    }
  }

  return (
    <>
      <ConfirmActionModal
        open={open && token === null}
        onOpenChange={(next) => {
          if (!next && revealingRef.current) return
          onOpenChange(next)
        }}
        icon={KeyRound}
        title={`Rotate token for ${agentId ?? ""}?`}
        description="The agent's current token stops working immediately. Anything connected with it, for example an OpenCode or Claude Code session connected through the plugin, loses access until it is updated with the new token. The new token is shown once, right after you confirm."
        confirmLabel="Rotate token"
        busyLabel="Rotating..."
        onConfirm={async () => {
          if (!agentId) return
          try {
            const minted = await onConfirmed(agentId)
            revealingRef.current = true
            setToken(minted)
          } catch (e: unknown) {
            toastError(e, `Failed to rotate token for ${agentId}`)
            // Re-throw so the shared modal stays open with the reason
            // inline and the operator can retry.
            throw e
          }
        }}
      />

      <Dialog
        open={open && token !== null}
        onOpenChange={(next) => {
          if (!next) onOpenChange(false)
        }}
      >
        <DialogContent
          className="w-[calc(100vw-2rem)] sm:!max-w-lg bg-card border-border text-card-foreground max-h-[90dvh] overflow-y-auto"
          onInteractOutside={(e) => e.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle className="text-lg">
              New token for {agentId ?? ""}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              The previous token no longer works.
            </DialogDescription>
          </DialogHeader>

          <div className="flex items-start gap-2 p-3 bg-amber-500/10 border border-amber-500/30 rounded-lg">
            <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 flex-shrink-0" />
            <div className="text-sm text-amber-700 dark:text-amber-500">
              Copy this token now — it cannot be shown again once you close
              this dialog. Update every client that used the old one.
            </div>
          </div>

          <div className="space-y-1 min-w-0">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Token
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void copyToken()}
                title="Copy token"
              >
                <Copy className="h-3.5 w-3.5 mr-1.5" />
                {copied ? "Copied" : "Copy token"}
              </Button>
            </div>
            <code className="block font-mono text-xs bg-muted/40 border border-border rounded-md p-3 [overflow-wrap:anywhere] select-all">
              {token}
            </code>
          </div>

          <DialogFooter className="gap-2">
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
