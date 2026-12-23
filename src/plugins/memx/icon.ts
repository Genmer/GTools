// 简约白底手绘 M 图标，与紫色渐变本机 memex.app 直观区分
const MEMX_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <path d="M26 16 Q66 13 102 17 Q115 19 114 34 Q117 66 113 101 Q111 115 96 114 Q62 118 28 113 Q15 111 16 96 Q13 62 17 29 Q18 17 26 16 Z" fill="#e5e7eb" transform="translate(3,4)"/>
  <path d="M24 14 Q64 11 100 15 Q113 17 112 32 Q115 64 111 99 Q109 113 94 112 Q60 116 26 111 Q13 109 14 94 Q11 60 15 27 Q16 15 24 14 Z" fill="#ffffff" stroke="#18181b" stroke-width="5.5" stroke-linejoin="round"/>
  <path d="M35 89 Q37 62 39 40 Q49 58 64 73 Q78 56 91 39 Q91 64 93 88" fill="none" stroke="#18181b" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M38 99 Q64 95 90 98" fill="none" stroke="#0d9488" stroke-width="4.5" stroke-linecap="round"/>
</svg>`

export const MEMX_ICON = `data:image/svg+xml;utf8,${encodeURIComponent(MEMX_SVG)}`
