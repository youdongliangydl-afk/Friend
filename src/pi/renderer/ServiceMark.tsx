const paths:Record<string,string> = {
    openai: '<g transform="translate(1.8 1.8) scale(.9)" stroke="currentColor" stroke-width="2.55" stroke-linecap="round" stroke-linejoin="round" fill="none">' +
      Array.from({length:6}, (_,i)=>'<path transform="rotate('+60*i+' 18 18)" d="M19.894 3.281A8.041 8.041 0 0 0 6.2 9v7.268L18 23.08"/>').join('')+'</g>',
    deepseek: '<path fill="#4C76FF" fill-rule="evenodd" d="M34.85 7.3c.17 2.75-1.24 5.4-4.85 6.68.36 4.07-.66 7.6-3.63 10.51 1 .53 2.55.7 3.55.51-.98 1.29-3.11 1.92-5.55 1.25C16.6 31.6 4.58 28.08 1.43 17.57-.58 11.03 5.17 6.39 11.04 8.93c4.77 1.95 9.88 8.78 14 9.11 1.84.15 2.47-1.86 2.57-4.03-2.91-.8-4.9-3.65-4.4-6.66 1.72.06 3.33.55 4.22 1.57.2-1.8 1.53-3.77 3.63-4.27.7 1.5.7 2.72.26 4.04 1.1-.86 2.26-1.34 3.53-1.39ZM3.28 16.14c2.23-3.02 5.48-2.95 8.4-.63 3.22 2.6 5.44 6.91 9.19 8.48-6.49 1.67-14.53-1.57-17.59-7.85Zm5.42-4.09a1.02 1.02 0 1 0 2.04 0 1.02 1.02 0 1 0-2.04 0Z"/>',
    minimax: '<g fill="none" stroke-width="3.7" stroke-linecap="round" stroke-linejoin="round"><path stroke="#fc4b48" d="M2.8 23.65 8.6 10.8q1.2-2.5 2.36.03l5.8 12.8q1.19 2.55 2.36 0l5.87-12.8q1.17-2.53 2.36 0l5.84 12.82"/><path stroke="#ff8763" d="m7.6 25.6 4.85-10.8"/><path stroke="#fa3153" d="M23.48 14.7 28.3 25.6"/></g>',
    glm: '<g fill="#3458ef"><path d="M3.3 6.2h29.55l-3.2 5.3H1.6l1.7-5.3Z"/><path d="m23.53 11.5 6.12.01-17.2 13.02h-6.1z" fill="#6787ff"/><path d="M6.35 24.53h28.18l-1.7 5.3H3.15z"/><path d="M14 15.77h8.1l-4.75 4.48H9.2z" fill="#3f67ff"/></g>',
    kimi: '<path d="M5 4h6.8v13.7L23.16 4.04h8.08L20.17 17.15 31.63 32h-8.25l-7.7-10.1-3.88 4.6V32H5Z" fill="currentColor"/><path fill="#1871ff" d="M20.08 17.18h10.9l-5.5 6.91z"/>',
    ark: '<path fill="#2357f7" d="M1.2 28.8 13.1 6.54c.83-1.57 2.98-1.66 3.9-.07l2.33 4.21-9.85 18.12z"/><path d="M15.41 28.8 25.74 9.94 34.83 28.8z" fill="#4387fc"/><path d="m15.4 28.8 5.52-10.12L26.4 28.8z" fill="#244cf0"/><path d="m11.6 21.53 4.04-7.5L23.7 28.8h-8.2z" fill="#59ccfa"/>',
    custom: '<g stroke="currentColor" stroke-width="2.55" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="m9.6 10.7-7 7.35 7 7.25M26.4 10.7l7 7.35-7 7.25M21.6 5.4l-7.2 25.2"/></g>'
  };

// Only the bundled, static vector paths can enter the SVG.
export function ServiceMark({id}:{id:string}) {
  return <span className="ma-mark"><svg aria-hidden="true" viewBox="0 0 36 36" fill="none" dangerouslySetInnerHTML={{__html:Object.hasOwn(paths,id)?paths[id]:paths.custom}}/></span>;
}
