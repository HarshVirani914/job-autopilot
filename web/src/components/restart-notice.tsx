// Shown after a setting that the services read only when they start. The dashboard is served by
// those services, so it cannot restart them itself.

import { RotateCwIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"

export function RestartNotice() {
  return (
    <Alert className="notice-enter" role="status">
      <RotateCwIcon />
      <AlertTitle>Saved. It takes effect when the services restart.</AlertTitle>
      <AlertDescription>
        Run <code className="font-mono text-foreground">otium stop</code>, then <code className="font-mono text-foreground">otium start</code>, or use Stop everything and Start in the menu bar item. A night that is running keeps the old setting until it ends.
      </AlertDescription>
    </Alert>
  )
}
