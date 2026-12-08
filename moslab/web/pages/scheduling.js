/* 调度：Windows 优先级层级与调度行为（《现代操作系统》2.4）。
 * 实现前挂占位页，落地后替换本文件实现。 */
import { makePage } from "./placeholder.js";

export const page = makePage("pt.sched.title", "pt.sched.sub");
