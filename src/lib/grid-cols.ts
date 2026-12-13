/**
 * 手機版商品格線「一欄／兩欄」的共用常數。
 * 預設兩欄；客人選了一欄時 <html> 帶 data-grid-cols="1"，CSS 變體 `one-up:` 吃這個屬性。
 *
 * 獨立成一般模組而不是放在 grid-cols-toggle.tsx：那支是 'use client'，
 * server component（layout）從它 import 的字串常數會變成 client reference，拿不到字串本身。
 */
export const GRID_COLS_STORAGE_KEY = 'sagon:grid-cols'
export const GRID_COLS_ATTR = 'data-grid-cols'

/** 放在 <body> 最前面、在任何內容繪製前執行，把上次的選擇套到 <html> */
export const GRID_COLS_SCRIPT = `try{if(localStorage.getItem('${GRID_COLS_STORAGE_KEY}')==='1')document.documentElement.setAttribute('${GRID_COLS_ATTR}','1')}catch(e){}`
