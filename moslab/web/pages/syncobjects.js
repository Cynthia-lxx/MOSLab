/* 同步对象：信号量、互斥体与事件的实操（《现代操作系统》2.3 IPC/同步）。
 * 实现前挂占位页，落地后替换本文件实现。 */
import { makePage } from "./placeholder.js";

export const page = makePage("pt.sync.title", "pt.sync.sub");
