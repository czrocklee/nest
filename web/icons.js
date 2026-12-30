const illustrations = new Map([
  ["🛒", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path fill='#8ac3a5' d='M9 17C8 14 2 11 4 8q1-2 4 0Q7 3 10 3t3 5q4-2 4 2l-3 7Z'/><path fill='#f4b572' d='M15 15l5-10a3.7 3.7 0 0 1 6.7 3.2L22 18Z'/><path d='M20 6l2.5 1.5M18 10l2.5 1.5'/><path fill='#f3cf72' d='M4 13h24l-2 13q-.3 2-2.5 2h-15Q6.3 28 6 26Z'/><path d='M11 16v1a5 5 0 0 0 10 0v-1' fill='none'/></g>"],
  ["🏪", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path d='M5 11h22v16H5Z'/><path fill='#95c1dc' d='M8 17h7v6H8zM19 17h5v10h-5z'/><path fill='#f39787' d='M6 5h20l3 6q0 5-5.2 2.3-2.6 3.2-5.2 0-2.6 3.2-5.2 0-2.6 3.2-5.2 0Q3 16 3 11Z'/><path d='M11 5h3l-.6 8.3q-2.6 3.2-5.2 0V11ZM18 5h3l2.8 6v2.3q-2.6 3.2-5.2 0Z'/><path d='M3 27h26'/></g>"],
  ["🍜", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path d='M11 12 26 3M15 13l13-6'/><path d='M5 15q1-5 5-4 3-4 7 0 7-3 10 4'/><circle cx='11' cy='13' r='4' fill='#f3cf72'/><path d='M11 23v4q5 2 10 0v-4Z'/><path fill='#f39787' d='M3 14h26c-1 8-6 11-13 11S4 22 3 14Z'/><path d='M4 18h24'/></g>"],
  ["🚃", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path d='M12 7 10 3h12l-2 4M10 23l-4 6m16-6 4 6M8 27h16'/><rect x='5' y='6' width='22' height='18' rx='4' fill='#8ac3a5'/><rect x='8' y='9' width='16' height='8' rx='1.5'/><path d='M16 9v8'/><circle cx='10' cy='20.5' r='1.35' fill='#f3cf72'/><circle cx='22' cy='20.5' r='1.35' fill='#f3cf72'/></g>"],
  ["🏫", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path fill='#f3cf72' d='M4 12h24v15H4z'/><path d='M10 27V9l6-5 6 5v18Z'/><path fill='#f39787' d='M2.5 12 4 9h5l7-6 7 6h5l1.5 3H22l-6-5-6 5Z'/><circle cx='16' cy='14' r='3.2'/><path d='M16 12.5V14l1 .5M7 16v2m0 3v2m18-7v2m0 3v2'/><path fill='#8ac3a5' d='M13 27v-6h6v6Z'/><path d='M2.5 27h27'/></g>"],
  ["🎨", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path fill='#f3cf72' d='M22 8C15 2 3 7 3 17c0 7 6 12 13 11 5-1 1-5 4-7 2-2 6 1 7-3 1-3-1-7-5-10Z'/><g stroke-width='1.35'><circle cx='9' cy='19' r='2.2' fill='#95c1dc'/><circle cx='10' cy='12.5' r='2.2' fill='#f39787'/><circle cx='16.5' cy='10' r='2.2' fill='#8ac3a5'/></g><path fill='#beb0da' d='m18 15 8-11q2-2 3 .5.4 1-1 2.5l-8 10Z'/><path fill='#f39787' d='M18 14c-4 0-3 4-5 6 4 1 8-1 8-4Z'/></g>"],
  ["🎒", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><rect x='12' y='3' width='8' height='7' rx='3'/><rect x='3' y='15' width='26' height='11' rx='3' fill='#f4b572'/><rect x='6.5' y='6' width='19' height='22.5' rx='5' fill='#f39787'/><path d='M7 12q9 4 18 0' fill='none'/><rect x='14' y='12' width='4' height='4' rx='1' fill='#f3cf72'/><rect x='10' y='19' width='12' height='6.5' rx='2' fill='#fffaf1'/><path d='M10 21.5h12'/></g>"],
  ["🏥", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><rect x='11' y='4' width='10' height='8' rx='2.5'/><rect x='3' y='8' width='26' height='19' rx='4' fill='#f39787'/><path d='M3 16h4m18 0h4'/><path d='M14 12h4v3.5h3.5v4H18V23h-4v-3.5h-3.5v-4H14Z'/></g>"],
  ["💡", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path d='M16 2v2M4 6l2.5 2M28 6l-2.5 2M2.5 15H5m22 0h2.5'/><path fill='#f3cf72' d='M12 23c0-4-5-4-5-10a9 9 0 0 1 18 0c0 6-5 6-5 10Z'/><path d='M16 22v-6l-3-3m3 3 3-3' fill='none'/><path fill='#95c1dc' d='M11.5 22h9v3.5a4.6 3.5 0 0 1-9 0Z'/><path d='M12 25h8M11 11l1-1' stroke='#fffaf1' stroke-width='2'/><path d='M12 25h8'/></g>"],
  ["📺", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path d='m11 3 5 5 5-5M10 24l-3 4m15-4 3 4'/><rect x='3' y='7.5' width='26' height='18' rx='4' fill='#beb0da'/><rect x='6' y='10.5' width='16' height='12' rx='2.5'/><path fill='#f39787' d='M12 13.5v6l5-3Z'/><path d='M25.5 14v.5m0 4v.5' stroke-width='2.3'/></g>"],
  ["👕", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#95c1dc'><path d='M11 4 6 6l-4 8 5 2.5 2-3V27q7 2 14 0V13.5l2 3 5-2.5-4-8-5-2Z'/><path fill='#fffaf1' d='M11 4q5 2 10 0a5 5 0 0 1-10 0Z'/><path fill='#fffaf1' d='M16.5 13H21v4l-2.25 1-2.25-1Z'/><path d='m4 11 5 2.5m14 0 5-2.5'/></g>"],
  ["🛋️", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#8ac3a5'><path d='M6 22v5h3l1-5m12 0 1 5h3v-5' fill='#f4b572'/><rect x='5' y='6' width='22' height='15' rx='5'/><path d='M16 7v10'/><rect x='7' y='16' width='18' height='6' rx='2' fill='#fffaf1'/><path d='M9 20h14v-4a3.25 3.25 0 0 1 6.5 0v5q0 3-3 3h-21q-3 0-3-3v-5A3.25 3.25 0 0 1 9 16Z'/></g>"],
  ["🎡", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><circle cx='16' cy='14.5' r='10.5'/><path d='M16 4v21M7 9l18 11M7 20 25 9M9 29l7-14.5L23 29M6 29h20' fill='none'/><g fill='#f39787'><circle cx='16' cy='4.5' r='2.5'/><circle cx='6.5' cy='20' r='2.5'/><circle cx='25.5' cy='20' r='2.5'/></g><g fill='#f3cf72'><circle cx='6.5' cy='9' r='2.5'/><circle cx='25.5' cy='9' r='2.5'/><circle cx='16' cy='24.5' r='2.5'/></g><circle cx='16' cy='14.5' r='2.8'/></g>"],
  ["🧳", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path d='M12 10V4q0-1 1-1h6q1 0 1 1v6M10 26v3m12-3v3' fill='none'/><rect x='5' y='8' width='22' height='18.5' rx='4' fill='#f4b572'/><path d='M10 8v18m12-18v18'/><path fill='#95c1dc' d='m13 14 5-1.5 1.5 5-5 1.5Z'/></g>"],
  ["🎁", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#f39787'><path d='M16 10C6 10 5 4 9 3s6 4 7 7Zm0 0c10 0 11-6 7-7s-6 4-7 7Z'/><rect x='5' y='12' width='22' height='16' rx='2' fill='#f3cf72'/><rect x='3' y='9' width='26' height='6' rx='1.5' fill='#f3cf72'/><path d='M13.5 9h5v19h-5Z'/></g>"],
  ["☂️", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#95c1dc'><path d='M16 3v22a3.5 3.5 0 0 0 7 0v-1' fill='none'/><path d='M3 17a13 12 0 0 1 26 0q-4-4-8 0-5-4-10 0-4-4-8 0Z'/><path fill='#fffaf1' d='M11 17Q11 8 16 5q5 3 5 12-5-4-10 0Z'/></g>"],
  ["🏡", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><path fill='#8ac3a5' d='M18 16c0-3 2-4 2-6 0-7 7-7 7 0 0 2 2 3 2 6 0 6-11 6-11 0Z'/><path d='M23.5 15v12m0-9 2-2'/><path d='M5 15 12 9l7 6v12H5Z'/><path fill='#f4b572' d='M2 15 12 6l10 9-2 2-8-7-8 7Z'/><path fill='#f4b572' d='M10 27v-8h4v8Z'/><path d='M3 27h26'/></g>"],
  ["💴", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#fffaf1'><rect x='3' y='7' width='23' height='19' rx='3' fill='#8ac3a5'/><path fill='#f3cf72' d='m6 12 14-9 5 9Z'/><path fill='#8ac3a5' d='M6 11h19q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V8.5Q3 11 6 11Z'/><path d='M29 16h-6a3 3 0 0 0 0 6h6Z'/><circle cx='23.5' cy='19' r='1' fill='#23493f' stroke='none'/></g>"],
  ["📌", "<g stroke='#23493f' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round' fill='#beb0da'><path d='M5 11h22l-1 14q0 2-2 2H8q-2 0-2-2Z'/><rect x='3' y='6' width='26' height='6' rx='1.8' fill='#fffaf1'/><path d='M12 12v3h8v-3' fill='#fffaf1'/><g fill='#fffaf1' stroke='none'><circle cx='10.5' cy='21' r='1.55'/><circle cx='16' cy='21' r='1.55'/><circle cx='21.5' cy='21' r='1.55'/></g></g>"],
]);

// Only the built-in symbols have fixed artwork shared by every list.
const templates = new Map();

export function icon(symbol) {
  const template = templates.get(symbol);
  if (template) return template.cloneNode(true);

  const span = document.createElement("span");
  span.className = "icon";
  span.textContent = symbol;
  const drawing = illustrations.get(symbol);
  if (drawing) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 32 32");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = drawing;
    span.classList.add("illustrated");
    span.append(svg);
    templates.set(symbol, span.cloneNode(true));
  }
  return span;
}
