// The settings page's layout: a group is a heading over a ruled list of rows, and a row puts
// what a setting is on the left and the control that changes it on the right. It owns layout
// only; the forms own their values and saving.

import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

export function SettingsGroup({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("flex flex-col", className)}>
      <header className="flex items-baseline justify-between gap-3 pb-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {aside ? <div className="min-w-0 text-xs text-muted-foreground">{aside}</div> : null}
      </header>
      <div className="flex flex-col divide-y divide-border border-y">{children}</div>
    </section>
  )
}

export function SettingRow({ label, hint, htmlFor, children }: { label: string; hint?: ReactNode; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-8 gap-y-2 py-4 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        <label htmlFor={htmlFor} className="text-sm font-medium">
          {label}
        </label>
        {hint ? <p className="text-xs/5 text-muted-foreground">{hint}</p> : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </div>
  )
}
