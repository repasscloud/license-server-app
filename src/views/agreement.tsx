/** @jsxImportSource hono/jsx */
/** Agreement text: `## headings`, `- lists` and paragraphs. Everything is escaped; there is no HTML in it. */
export const AgreementText = ({ body }: { body: string }) => <div class="agreement">
  {body.split(/\n{2,}|\n(?=## )/).map((block) => {
    if (block.startsWith('## ')) { const [head, ...rest] = block.split('\n'); return <><h2>{head!.slice(3)}</h2>{rest.length ? <Lines lines={rest} /> : null}</>; }
    return <Lines lines={block.split('\n')} />;
  })}
</div>;
const Lines = ({ lines }: { lines: string[] }) => {
  const out = []; let items: string[] = [];
  const flush = () => { if (items.length) out.push(<ul>{items.map((i) => <li>{i}</li>)}</ul>); items = []; };
  for (const l of lines) if (l.startsWith('- ')) items.push(l.slice(2)); else if (l.trim()) { flush(); out.push(<p>{l}</p>); }
  flush();
  return <>{out}</>;
};
