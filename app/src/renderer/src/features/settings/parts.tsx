import { Label } from '@/components/ui/label'

export function Section(props: { title: string; hint?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="grid gap-4 border-b py-6 last:border-0 md:grid-cols-[200px_1fr] md:gap-8">
      <div>
        <h2 className="text-sm font-semibold">{props.title}</h2>
        {props.hint && <p className="text-muted-foreground mt-1 text-xs">{props.hint}</p>}
      </div>
      <div className="grid max-w-lg gap-4">{props.children}</div>
    </section>
  )
}

export function Field(props: { label: string; hint?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="grid gap-1.5">
      <Label>{props.label}</Label>
      {props.children}
      {props.hint && <p className="text-muted-foreground text-xs">{props.hint}</p>}
    </div>
  )
}
