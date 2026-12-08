/* 经典 IPC 问题：哲学家就餐、读者-写者、睡眠理发师（《现代操作系统》2.5）。
 * 实现前挂占位页，落地后替换本文件实现。 */
import { makePage } from "./placeholder.js";

export const page = makePage("pt.classic.title", "pt.classic.sub");
