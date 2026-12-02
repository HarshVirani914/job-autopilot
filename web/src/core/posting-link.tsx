// The link to a job's posting. The address comes from job boards, agents and imported rows,
// so only a web address is made a link.

import { ExternalLinkIcon } from "lucide-react"

import { cn } from "@/lib/utils"

const web = (url: string): boolean => /^https?:\/\//i.test(url)

export function PostingLink({ url, className }: { url: string; className?: string }) {
  if (!web(url)) return null
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={cn("inline-flex items-center gap-1.5 self-start underline", className)}>
      <ExternalLinkIcon aria-hidden className="size-3.5" />
      Open the posting
    </a>
  )
}
