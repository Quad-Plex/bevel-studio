import type { ReactNode } from 'react';

export type SectionProps = {
  title: string;
  /** Right-aligned status for the heading, e.g. an "Updating" indicator. */
  meta?: ReactNode;
  children: ReactNode;
};

/** One labelled group of controls in the inspector. */
export function Section({ title, meta, children }: SectionProps) {
  return (
    <section className="section">
      <header className="section-head">
        <h2 className="section-title">{title}</h2>
        {meta != null && <div className="section-meta">{meta}</div>}
      </header>
      <div className="section-body">{children}</div>
    </section>
  );
}
