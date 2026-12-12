/** 报告页样式：用 Orca / shadcn 的主题变量，同时给出普通浏览器里的默认值。 */

export const CSS = `
.r{font-family:var(--font-sans,system-ui,-apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif);
 color:var(--foreground,#171717);background:var(--background,#fff);line-height:1.55;font-size:14px;
 max-width:1080px;margin:0 auto;padding:20px 16px 40px}
.r h1{font-size:22px;margin:0 0 4px}.r h2{font-size:17px;margin:32px 0 10px;display:flex;gap:8px;align-items:center}
.r h3{font-size:14px;margin:16px 0 6px}
.r .sub{color:var(--muted-foreground,#666)}
.r .num{display:inline-flex;width:22px;height:22px;border-radius:50%;align-items:center;justify-content:center;
 background:var(--primary,#171717);color:var(--primary-foreground,#fff);font-size:12px}
.r .chips{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
.r .chip{border:1px solid var(--border,#e5e5e5);border-radius:999px;padding:2px 10px;font-size:12px;background:var(--card,#fff)}
.r .chip b{font-weight:600}
.r .flow{display:flex;flex-wrap:wrap;align-items:stretch;gap:6px;margin:14px 0}
.r .step{flex:1 1 0;min-width:80px;display:flex;flex-direction:column;border:1px solid var(--border,#e5e5e5);
 border-radius:var(--radius,10px);padding:10px;background:var(--card,#fff);color:var(--card-foreground,#171717)}
.r .step .t{font-weight:600}.r .step .o{font-size:12px;color:var(--muted-foreground,#666);margin:4px 0;flex:1}
.r .step .m{font-size:12px;font-family:var(--font-mono,ui-monospace,monospace)}
.r .gate{margin-top:8px;font-size:11px;padding:2px 6px;border-radius:6px;text-align:center;
 background:var(--secondary,#f4f4f5);color:var(--secondary-foreground,#171717);border:1px dashed var(--border,#d4d4d8)}
.r table{border-collapse:collapse;width:100%;font-size:13px}
.r th,.r td{border-bottom:1px solid var(--border,#e5e5e5);padding:6px 8px;text-align:left;vertical-align:top}
.r th{color:var(--muted-foreground,#666);font-weight:500;white-space:nowrap}
.r .scroll{overflow-x:auto}
.r .warn{background:color-mix(in srgb,var(--destructive,#dc2626) 9%,transparent)}
.r .tag{display:inline-block;font-size:11px;padding:0 6px;border-radius:4px;border:1px solid currentColor;white-space:nowrap}
.r .tag.bad{color:var(--destructive,#dc2626)}.r .tag.ok{color:var(--chart-2,#16a34a)}
.r .who{display:inline-block;padding:0 6px;border-radius:4px;color:#fff;font-size:12px;white-space:nowrap}
.r .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px}
.r .card{border:1px solid var(--border,#e5e5e5);border-radius:var(--radius,10px);padding:12px;background:var(--card,#fff);
 color:var(--card-foreground,#171717)}
.r .char{display:flex;gap:12px}.r .char img{width:96px;border-radius:6px;border:1px solid var(--border,#e5e5e5);flex:none;align-self:flex-start}
.r .kv{font-size:12px;margin:2px 0}.r .kv span{color:var(--muted-foreground,#666)}
.r .frames{display:flex;flex-wrap:wrap;gap:8px}.r .frames figure{margin:0;font-size:11px;color:var(--muted-foreground,#666)}
.r .frames img{display:block;height:90px;border-radius:4px}
.r .ladder{display:grid;grid-template-columns:70px repeat(var(--n),minmax(64px,1fr));gap:6px;align-items:center;font-size:12px}
.r .ladder img{width:100%;border-radius:4px;display:block}
.r .ladder .h{color:var(--muted-foreground,#666);font-size:11px;text-align:center}
.r .page img{max-width:100%;border:1px solid var(--border,#e5e5e5);border-radius:6px}
.r video{width:100%;max-width:320px;border-radius:8px;background:#000}
.r .vid-note{display:flex;gap:12px;align-items:flex-start;font-size:12px}.r .vid-note img{width:120px;border-radius:6px}
.r .bar{height:10px;border-radius:5px;background:var(--chart-1,#2563eb)}
.r .bar.hot{background:var(--chart-5,#ea580c)}
.r .issue{border-left:3px solid var(--chart-5,#ea580c);padding:6px 10px;margin:6px 0;background:var(--muted,#f4f4f5)}
.r code{font-family:var(--font-mono,ui-monospace,monospace);font-size:12px}
.r details summary{cursor:pointer;color:var(--muted-foreground,#666);margin:8px 0}
.r .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px}
.r .panel-thumb{width:48px;border-radius:3px}
.r audio{height:32px;max-width:100%;vertical-align:middle}
.r .aud{color:var(--muted-foreground,#666)}
.r .crops{display:flex;flex-wrap:wrap;gap:4px;margin:6px 0}.r .crops img{width:56px;height:56px;border-radius:4px;object-fit:cover}
.r .portraits{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}.r .portraits img{height:120px;border-radius:4px}
.r .sample{font-size:12px;margin:6px 0;padding:6px 8px;border-radius:6px;background:var(--muted,#f4f4f5)}
.r .next{border:1px solid var(--chart-1,#2563eb);border-radius:var(--radius,10px);padding:10px 12px;margin:12px 0;
 background:color-mix(in srgb,var(--chart-1,#2563eb) 6%,transparent)}
.r .next pre{margin:6px 0 0;white-space:pre-wrap;font-family:var(--font-mono,ui-monospace,monospace);font-size:12px}
.r .strip{display:flex;flex-wrap:wrap;gap:4px}.r .strip figure{margin:0;font-size:10px;color:var(--muted-foreground,#666)}
.r .strip img{display:block;height:64px;border-radius:3px}
`;
