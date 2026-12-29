using System.Text.RegularExpressions;

using MosLab.Gui.Models;
using MosLab.Gui.Services;

namespace MosLab.Gui.Helpers;

/* Orchestration ⇄ assembly: two forms of the same program (auto-sync).
 * Ported from moslab/web/pages/win32api.js (programToAsm / asmToProgram).
 *
 * ProgramToAsm: block tree → real x86-64 (Intel syntax, Windows x64 calling
 * convention), always succeeds.
 * AsmToProgram: assembly text → block tree; recognizes only the canonical
 * subset this tool generates; beyond the subset → error with line number and
 * the frontend "unhooks" (becoming parseable again re-links automatically).
 *
 * Mapping conventions:
 *   $N / $N.ret / $N.ret.value        → mov reg, [slot_N]
 *   $N.out.p (struct / outint)        → [slot_N_out_p]
 *   $N.out.p.len_chars / .size        → [slot_N_out_p_len] / [slot_N_out_p_size]
 *   buf / bin out params (pointers)   → lea reg, [buf_N_p]
 *   string literals                   → lea reg, [str_K] (.data: du=UTF-16LE)
 *   null / empty                      → xor reg, reg
 *   repeat                            → push rbx + counter + .Lk_loop/test/je + .Lk_next/dec/jmp + .Lk_end/pop rbx
 *   if (&& ||, == != < <= > >=)       → cmp/test + jcc to .Lk_else / .Lk_chk_i / .Lk_end / .Lk_then
 */

public static class AsmSync
{
    public sealed class AsmErr
    {
        public int Ln;
        public string Line = "";
        public string Msg = "";
    }

    public sealed class AsmResult
    {
        public bool Ok;
        public List<ProgNode> Program = new();
        public AsmErr? Err;
    }

    private sealed class AsmExpr
    {
        public string T = "imm";   // imm | ref | neg | bin | cmp | and | or | str
        public long V;
        public string Label = "";
        public string Op = "";
        public string Str = "";
        public AsmExpr? L, R, E;
        public int N;
        public string Path = "";
    }

    private static readonly string[] ArgRegs = { "rcx", "rdx", "r8", "r9" };
    private static readonly AsmExpr Zero = new() { T = "imm", V = 0 };

    /// <summary>Parameter kinds that need no user input (out params / auto length / always-NULL pointers).</summary>
    public static bool IsAutoParam(WinApiParam p)
        => p.Hidden || p.Type.StartsWith("out:") || p.Type is "buf" or "bin" or "outint" or "ptr";

    private static string AsmIdent(string s)
    {
        var r = Regex.Replace(s, "[^0-9A-Za-z_]", "_");
        return r.Length == 0 ? "x" : r;
    }

    private static bool AsmIsInt(string s) => Regex.IsMatch(s.Trim(), "^-?(0x[0-9A-Fa-f]+|\\d+)$");

    private static string InvertCmp(string op) => op switch
    {
        "==" => "!=", "!=" => "==", "<" => ">=", ">=" => "<", ">" => "<=", "<=" => ">", _ => op,
    };

    // ---------------------------------------------------------------- tokenizer / expression parser

    private static List<string>? Tokenize(string src)
    {
        var toks = new List<string>();
        int i = 0;
        while (i < src.Length)
        {
            var c = src[i];
            if (char.IsWhiteSpace(c)) { i++; continue; }
            var two = src.Substring(i, Math.Min(2, src.Length - i));
            if (two is "==" or "!=" or "<=" or ">=" or "&&" or "||") { toks.Add(two); i += 2; continue; }
            if ("+-*/%()<>".Contains(c)) { toks.Add(c.ToString()); i++; continue; }
            if (c == '$' || char.IsLetterOrDigit(c) || c == '_')
            {
                int j = c == '$' ? i + 1 : i;
                if (c == '$' && j >= src.Length) return null;
                while (j < src.Length && (char.IsLetterOrDigit(src[j]) || src[j] is '_' or '.')) j++;
                toks.Add(src[i..j]);
                i = j;
                continue;
            }
            return null;
        }
        return toks;
    }

    private static AsmExpr? ParseExpr(List<string> toks, Func<string, string?> refLabel)
    {
        int pos = 0;
        string? Peek() => pos < toks.Count ? toks[pos] : null;
        string[] CmpOps = { "==", "!=", "<", "<=", ">", ">=" };

        AsmExpr? ParseOr()
        {
            var l = ParseAnd();
            if (l is null) return null;
            while (Peek() == "||")
            {
                pos++;
                var r = ParseAnd();
                if (r is null) return null;
                l = new AsmExpr { T = "or", L = l, R = r };
            }
            return l;
        }
        AsmExpr? ParseAnd()
        {
            var l = ParseCmp();
            if (l is null) return null;
            while (Peek() == "&&")
            {
                pos++;
                var r = ParseCmp();
                if (r is null) return null;
                l = new AsmExpr { T = "and", L = l, R = r };
            }
            return l;
        }
        AsmExpr? ParseCmp()
        {
            var l = ParseAdd();
            if (l is null) return null;
            if (CmpOps.Contains(Peek() ?? ""))
            {
                var op = Peek()!;
                pos++;
                var r = ParseAdd();
                if (r is null) return null;
                return new AsmExpr { T = "cmp", Op = op, L = l, R = r };
            }
            return l;
        }
        AsmExpr? ParseAdd()
        {
            var l = ParseMul();
            if (l is null) return null;
            while (Peek() is "+" or "-")
            {
                var op = Peek()!;
                pos++;
                var r = ParseMul();
                if (r is null) return null;
                l = new AsmExpr { T = "bin", Op = op, L = l, R = r };
            }
            return l;
        }
        AsmExpr? ParseMul()
        {
            var l = ParseUnary();
            if (l is null) return null;
            while (Peek() is "*" or "/" or "%")
            {
                var op = Peek()!;
                pos++;
                var r = ParseUnary();
                if (r is null) return null;
                l = new AsmExpr { T = "bin", Op = op, L = l, R = r };
            }
            return l;
        }
        AsmExpr? ParseUnary()
        {
            if (Peek() == "-")
            {
                pos++;
                var e = ParseUnary();
                return e is null ? null : new AsmExpr { T = "neg", E = e };
            }
            if (Peek() == "(")
            {
                pos++;
                var e = ParseOr();
                if (e is null || Peek() != ")") return null;
                pos++;
                return e;
            }
            var t = Peek();
            if (t is null) return null;
            pos++;
            if (t.StartsWith("$"))
            {
                var label = refLabel(t);
                return label is null ? null : new AsmExpr { T = "ref", Label = label };
            }
            if (AsmIsInt(t)) return new AsmExpr { T = "imm", V = ParseInt(t) };
            return null;
        }

        var ast = ParseOr();
        if (ast is null || pos != toks.Count) return null;
        return ast;
    }

    /// <summary>Condition expression → {Disjs} (|| between disjs, &amp;&amp; within a
    /// disj; non-comparison expressions become (e)!=0).</summary>
    private static ParsedCond? ParseCond(string cond, Func<string, string?> refLabel)
    {
        var toks = Tokenize(cond ?? "");
        if (toks is null || toks.Count == 0) return null;
        var ast = ParseExpr(toks, refLabel);
        if (ast is null) return null;

        List<Atom> AndAtoms(AsmExpr e)
        {
            var atoms = new List<Atom>();
            void Flat(AsmExpr x)
            {
                if (x.T == "and") { Flat(x.L!); Flat(x.R!); return; }
                if (x.T == "cmp") { atoms.Add(new Atom { Op = x.Op, L = x.L!, R = x.R! }); return; }
                atoms.Add(new Atom { Op = "!=", L = x, R = new AsmExpr { T = "imm", V = 0 } });
            }
            Flat(e);
            return atoms;
        }

        if (ast.T == "or")
        {
            var disjs = new List<List<Atom>>();
            void Flat(AsmExpr e)
            {
                if (e.T == "or") { Flat(e.L!); Flat(e.R!); }
                else disjs.Add(AndAtoms(e));
            }
            Flat(ast);
            return new ParsedCond { Disjs = disjs };
        }
        return new ParsedCond { Disjs = new List<List<Atom>> { AndAtoms(ast) } };
    }

    // ---------------------------------------------------------------- program → asm

    public static string ProgramToAsm(
        List<ProgNode> prog,
        Func<string, string?, WinApiItem?> specOf,
        Func<ProgNode, string> sigOf)
    {
        var code = new List<string>();
        var dataLines = new List<string>();
        var strings = new List<(string Key, string Value)>();
        var strKey = new Dictionary<string, string>();
        var loopStack = new List<int>();
        int lblN = 0;
        void Emit(string s) => code.Add(s);

        // pre-scan: slot numbering (DFS order, matching the backend $N numbering)
        var callParams = new Dictionary<int, WinApiParam[]>();
        var callQueue = new Queue<(int N, ProgNode Node, WinApiParam[] Params)>();
        void Prescan(List<ProgNode> nodes)
        {
            foreach (var nd in nodes)
            {
                if (nd.Kind == "call")
                {
                    var n = callParams.Count + 1;
                    var spec = specOf(nd.Api, nd.Module);
                    var pars = spec?.Params ?? Array.Empty<WinApiParam>();
                    callParams[n] = pars;
                    callQueue.Enqueue((n, nd, pars));
                }
                Prescan(nd.Body);
                Prescan(nd.Else);
            }
        }
        Prescan(prog);

        string StrLabel(string value)
        {
            if (strKey.TryGetValue(value, out var k)) return k;
            var key = "str_" + (strings.Count + 1);
            strings.Add((key, value));
            strKey[value] = key;
            return key;
        }

        // reference → assembly label (based on pre-scanned param types); null when unrepresentable
        string? RefLabel(string rf)
        {
            var parts = rf[1..].Split('.');
            if (!int.TryParse(parts[0], out var n) || !callParams.TryGetValue(n, out var call)) return null;
            var rest = parts.Skip(1).Where(s => s is not "ret" and not "value").ToList();
            if (rest.Count == 0) return $"slot_{n}";
            if (rest[0] != "out") return null;
            var pname = rest.Count > 1 ? rest[1] : null;
            var p = pname is null ? null : call.FirstOrDefault(q => q.Name == pname);
            if (p is null) return $"slot_{n}_out_{AsmIdent(string.Join("_", rest.Skip(1)))}";
            var leaf = rest.Count > 2 ? rest[2] : null;
            if (p.Type == "buf") return leaf == "len_chars" ? $"slot_{n}_out_{AsmIdent(pname!)}_len" : $"buf_{n}_{AsmIdent(pname!)}";
            if (p.Type == "bin") return leaf == "size" ? $"slot_{n}_out_{AsmIdent(pname!)}_size" : $"buf_{n}_{AsmIdent(pname!)}";
            return $"slot_{n}_out_{AsmIdent(pname!)}";
        }

        // expression AST → instructions (result in reg); unsupported comparison/logic nodes return false
        bool GenExpr(AsmExpr? e, string reg)
        {
            if (e is null) return false;
            if (e.T == "imm") { Emit($"mov {reg}, {e.V}"); return true; }
            if (e.T == "ref") { Emit($"mov {reg}, [{e.Label}]"); return true; }
            if (e.T == "neg")
            {
                if (!GenExpr(e.E, reg)) return false;
                Emit($"neg {reg}");
                return true;
            }
            if (e.T is "cmp" or "and" or "or") return false;
            if (!GenExpr(e.L, "rax")) return false;
            Emit("push rax");
            if (!GenExpr(e.R, "rax")) { code.RemoveAt(code.Count - 1); return false; }
            Emit("mov r10, rax");
            Emit("pop rax");
            switch (e.Op)
            {
                case "+": Emit("add rax, r10"); break;
                case "-": Emit("sub rax, r10"); break;
                case "*": Emit("imul rax, r10"); break;
                case "/": Emit("cqo"); Emit("idiv r10"); break;
                case "%": Emit("cqo"); Emit("idiv r10"); Emit("mov rax, rdx"); break;
                default: return false;
            }
            if (reg != "rax") Emit($"mov {reg}, rax");
            return true;
        }

        void EmitValue(string? v, string reg)
        {
            if (v is null || v.Trim().Length == 0) { Emit($"xor {reg}, {reg}"); return; }
            var s = v.Trim();
            if (AsmIsInt(s))
            {
                Emit($"mov {reg}, {ParseInt(s)}");
                return;
            }
            if (s.StartsWith("$") || Regex.IsMatch(s, "[+\\-*/%()]"))
            {
                var toks = Tokenize(s);
                var ast = toks is null ? null : ParseExpr(toks, RefLabel);
                if (ast is not null && GenExpr(ast, reg)) return;
                Emit(I18n.Tz("; [!] 该引用/表达式无法在汇编中表达，按 0 处理"));
                Emit($"xor {reg}, {reg}");
                return;
            }
            Emit($"lea {reg}, [{StrLabel(s)}]");
        }

        var JmpTrue = new Dictionary<string, string> { ["=="] = "je", ["!="] = "jne", ["<"] = "jl", ["<="] = "jle", [">"] = "jg", [">="] = "jge" };
        var JmpFalse = new Dictionary<string, string> { ["=="] = "jne", ["!="] = "je", ["<"] = "jge", ["<="] = "jg", [">"] = "jle", [">="] = "jl" };

        void EmitCall(ProgNode node)
        {
            if (callQueue.Count == 0) return;
            var (n, _, pars) = callQueue.Dequeue();
            var spec = specOf(node.Api, node.Module);
            if (node.Module is not null) dataLines.Add($"mod_{n}: du \"{node.Module}\", 0");
            Emit($"; [{n}] {sigOf(node)}");
            for (int i = 0; i < Math.Min(pars.Length, 4); i++)
            {
                var p = pars[i];
                var reg = ArgRegs[i];
                var v = ndArg(node, p);
                if (p.Type.StartsWith("out:")) Emit($"lea {reg}, [slot_{n}_out_{AsmIdent(p.Name)}]");
                else if (p.Type is "buf" or "bin") Emit($"lea {reg}, [buf_{n}_{AsmIdent(p.Name)}]");
                else if (p.Type == "ptr") Emit($"xor {reg}, {reg}");
                else EmitValue(v, reg);
            }
            int frameSize = 0;
            if (pars.Length > 4)
            {
                frameSize = (int)Math.Ceiling((0x20 + 8.0 * (pars.Length - 4)) / 16) * 16;
                Emit($"sub rsp, 0x{frameSize:x}");
                for (int i = 4; i < pars.Length; i++)
                {
                    var p = pars[i];
                    var v = ndArg(node, p);
                    if (p.Type.StartsWith("out:")) Emit($"lea rax, [slot_{n}_out_{AsmIdent(p.Name)}]");
                    else if (p.Type is "buf" or "bin") Emit($"lea rax, [buf_{n}_{AsmIdent(p.Name)}]");
                    else if (p.Type == "ptr") Emit("xor eax, eax");
                    else EmitValue(v, "rax");
                    Emit($"mov qword [rsp+0x{0x20 + 8 * (i - 4):x}], rax");
                }
            }
            Emit($"call {node.Api}");
            if (frameSize != 0) Emit($"add rsp, 0x{frameSize:x}");
            Emit($"mov [slot_{n}], rax");
            dataLines.Add($"slot_{n}: dq 0   ; ${n}.ret.value");
            foreach (var p in pars)
            {
                if (p.Type.StartsWith("out:"))
                {
                    dataLines.Add($"slot_{n}_out_{AsmIdent(p.Name)}: dq 0   ; ${n}.out.{p.Name}");
                }
                else if (p.Type == "buf")
                {
                    dataLines.Add($"slot_{n}_out_{AsmIdent(p.Name)}_len: dq 0   ; ${n}.out.{p.Name}.len_chars");
                    dataLines.Add($"buf_{n}_{AsmIdent(p.Name)}: times 512 db 0   ; ${n}.out.{p.Name}{I18n.Tz("（wchar 缓冲区指针）")}");
                }
                else if (p.Type == "bin")
                {
                    dataLines.Add($"slot_{n}_out_{AsmIdent(p.Name)}_size: dq 0   ; ${n}.out.{p.Name}.size");
                    dataLines.Add($"buf_{n}_{AsmIdent(p.Name)}: times 256 db 0   ; ${n}.out.{p.Name}{I18n.Tz("（字节缓冲区指针）")}");
                }
            }
        }

        static string? ndArg(ProgNode node, WinApiParam p)
            => node.Args.TryGetValue(p.Name, out var v) ? v : null;

        void EmitRepeat(ProgNode node)
        {
            var k = ++lblN;
            loopStack.Add(k);
            Emit(I18n.Tz("; [块] repeat {times}").Replace("{times}", node.Times));
            Emit("push rbx");
            EmitValue(node.Times, "rbx");
            Emit($".L{k}_loop:");
            Emit("test rbx, rbx");
            Emit($"je .L{k}_end");
            EmitNodes(node.Body);
            Emit($".L{k}_next:");
            Emit("dec rbx");
            Emit($"jmp .L{k}_loop");
            Emit($".L{k}_end:");
            Emit("pop rbx");
            loopStack.RemoveAt(loopStack.Count - 1);
        }

        void EmitAtom(Atom a, string target, bool jumpOnTrue)
        {
            var map = jumpOnTrue ? JmpTrue : JmpFalse;
            if (!GenExpr(a.L, "rax"))
            {
                Emit(I18n.Tz("; [!] 条件原子无法表达，按恒假处理"));
                Emit("xor rax, rax");
                Emit("test rax, rax");
                Emit($"{map[a.Op]} {target}");
                return;
            }
            if (a.R is { T: "imm" })
            {
                Emit($"cmp rax, {a.R.V}");
            }
            else
            {
                Emit("push rax");
                if (!GenExpr(a.R, "rax"))
                {
                    code.RemoveAt(code.Count - 1);
                    Emit(I18n.Tz("; [!] 条件原子无法表达，按恒假处理"));
                    Emit("xor rax, rax");
                    Emit("test rax, rax");
                    Emit($"{map[a.Op]} {target}");
                    return;
                }
                Emit("mov r10, rax");
                Emit("pop rax");
                Emit("cmp rax, r10");
            }
            Emit($"{map[a.Op]} {target}");
        }

        void EmitIf(ProgNode node)
        {
            var k = ++lblN;
            var elseEmpty = node.Else.Count == 0;
            Emit(I18n.Tz("; [块] if {cond}").Replace("{cond}", node.Cond));
            var parsed = ParseCond(node.Cond, RefLabel);
            if (parsed is null)
            {
                Emit(I18n.Tz("; [!] 条件无法表达，按恒假处理（原条件 {cond}）").Replace("{cond}", node.Cond));
                Emit("xor rax, rax");
                Emit("test rax, rax");
                Emit($"je {(elseEmpty ? $".L{k}_end" : $".L{k}_else")}");
            }
            else if (parsed.Disjs.Count == 1)
            {
                foreach (var a in parsed.Disjs[0]) EmitAtom(a, elseEmpty ? $".L{k}_end" : $".L{k}_else", false);
            }
            else
            {
                for (int i = 0; i < parsed.Disjs.Count; i++)
                {
                    if (i > 0) Emit($".L{k}_chk_{i + 1}:");
                    var falseT = i == parsed.Disjs.Count - 1 ? (elseEmpty ? $".L{k}_end" : $".L{k}_else") : $".L{k}_chk_{i + 2}";
                    foreach (var a in parsed.Disjs[i]) EmitAtom(a, falseT, false);
                    Emit($"jmp .L{k}_then");
                }
                Emit($".L{k}_then:");
            }
            EmitNodes(node.Body);
            if (!elseEmpty)
            {
                Emit($"jmp .L{k}_end");
                Emit($".L{k}_else:");
                EmitNodes(node.Else);
            }
            Emit($".L{k}_end:");
        }

        void EmitNodes(List<ProgNode> nodes)
        {
            foreach (var nd in nodes)
            {
                switch (nd.Kind)
                {
                    case "call": EmitCall(nd); break;
                    case "repeat": EmitRepeat(nd); break;
                    case "if": EmitIf(nd); break;
                    case "break" or "continue":
                        if (loopStack.Count == 0)
                        {
                            Emit(I18n.Tz("; [!] {kind} 不在任何循环内，已忽略").Replace("{kind}", nd.Kind));
                        }
                        else
                        {
                            Emit($"jmp .L{loopStack[^1]}_{(nd.Kind == "break" ? "end" : "next")}");
                        }
                        break;
                }
            }
        }

        Emit("entry:");
        EmitNodes(prog);
        Emit("ret");

        var strData = strings.Select(sv =>
        {
            var ascii = sv.Value.Length > 0 && sv.Value.All(c => c >= 0x20 && c <= 0x7E) && !sv.Value.Contains('"');
            if (ascii) return $"{sv.Key}: du \"{sv.Value}\", 0";
            var words = string.Join(", ", sv.Value.Select(c => "0x" + ((int)c).ToString("x")));
            return $"{sv.Key}: dw {words}{(words.Length > 0 ? ", " : "")}0";
        }).ToList();

        var header = new List<string>
        {
            I18n.Tz("; MOSLab 编排 ⇄ 汇编（同一程序的两种形态，自动同步）"),
            I18n.Tz("; 积木侧任何改动会自动重写本文本；编辑本文本会自动尝试还原为积木，"),
            I18n.Tz("; 超出规范子集则暂时脱钩（改回可解析状态即自动复联）。"),
            I18n.Tz("; Windows x64 调用约定 rcx/rdx/r8/r9 + 栈；$N → slot_N；字符串 → str_K（UTF-16LE）。"),
            "BITS 64",
            "default rel",
            "",
            "section .data",
            "align 8",
        };
        header.AddRange(dataLines);
        header.AddRange(strData);
        header.Add("");
        header.Add("section .text");
        return string.Join("\n", header.Concat(code));
    }

    // ---------------------------------------------------------------- asm → program (canonical subset only)

    private sealed class SymState
    {
        public Dictionary<string, AsmExpr> Reg = new();
        public Stack<AsmExpr> Stack = new();
        public Dictionary<int, AsmExpr> Stk = new();
    }

    private sealed class Atom
    {
        public string Op = "";
        public AsmExpr L = Zero, R = Zero;
        public string Target = "";
    }

    private sealed class ParsedCond
    {
        public List<List<Atom>> Disjs = new();
    }

    private static readonly HashSet<string> RegOk = new()
        { "rax", "rbx", "r10", "rcx", "rdx", "r8", "r9", "eax" };

    private static string Z(string key, Dictionary<string, string>? p = null)
    {
        var s = I18n.Tz(key);
        if (p is not null)
        {
            foreach (var (k, v) in p) s = s.Replace("{" + k + "}", v);
        }
        return s;
    }

    private static long ParseInt(string s)
    {
        var t = s.Trim();
        var neg = t.StartsWith("-");
        if (neg) t = t[1..];
        var v = t.StartsWith("0x") ? long.Parse(t[2..], System.Globalization.NumberStyles.HexNumber) : long.Parse(t);
        return neg ? -v : v;
    }

    public static AsmResult AsmToProgram(string text, Func<string, string?, WinApiItem?> specOf)
    {
        var rawLines = text.Replace("\r\n", "\n").Split('\n');
        var lines = new List<(int Ln, string T)>();
        for (int ix = 0; ix < rawLines.Length; ix++)
        {
            var s = rawLines[ix];
            var sb = new System.Text.StringBuilder();
            char? q = null;
            foreach (var ch in s)
            {
                if (q is not null) { sb.Append(ch); if (ch == q) q = null; }
                else if (ch == '"') { q = ch; sb.Append(ch); }
                else if (ch == ';') break;
                else sb.Append(ch);
            }
            lines.Add((ix + 1, sb.ToString().Trim()));
        }

        AsmResult Err(int ln, string line, string msg) => new()
        {
            Ok = false,
            Err = new AsmErr { Ln = ln, Line = line, Msg = msg },
        };

        // data section: string labels
        var strByLabel = new Dictionary<string, string>();
        var modBySlot = new Dictionary<string, string>();
        var pathBySlot = new Dictionary<string, string>();
        var inData = false;
        foreach (var (_, t) in lines)
        {
            if (t.StartsWith("section")) { inData = t.Contains("data"); continue; }
            if (!inData || t.Length == 0) continue;
            var m = Regex.Match(t, @"^(mod_\d+):\s*du\s+""(.*)"",\s*0$");
            if (m.Success) { modBySlot[m.Groups[1].Value] = m.Groups[2].Value; continue; }
            m = Regex.Match(t, @"^(modp_\d+):\s*du\s+""(.*)"",\s*0$");
            if (m.Success) { pathBySlot[m.Groups[1].Value] = m.Groups[2].Value; continue; }
            m = Regex.Match(t, @"^(str_\d+):\s*du\s+""(.*)"",\s*0$");
            if (m.Success) { strByLabel[m.Groups[1].Value] = m.Groups[2].Value; continue; }
            m = Regex.Match(t, @"^(str_\d+):\s*dw\s+(.+)$");
            if (m.Success)
            {
                var words = m.Groups[2].Value.Split(',')
                    .Select(x => x.Trim()).Where(x => x.Length > 0)
                    .Select(ParseInt)
                    .Select(v => (int)v)
                    .ToList();
                strByLabel[m.Groups[1].Value] = new string(words.Select(c => (char)c).ToArray()).TrimEnd('\0');
            }
        }

        AsmExpr? LabelSym(string lbl)
        {
            var m = Regex.Match(lbl, @"^slot_(\d+)$");
            if (m.Success) return new AsmExpr { T = "ref", N = int.Parse(m.Groups[1].Value), Path = "ret.value" };
            m = Regex.Match(lbl, @"^slot_(\d+)_out_(.+?)(_(len|size))?$");
            if (m.Success)
            {
                var suffix = m.Groups[4].Value switch { "len" => ".len_chars", "size" => ".size", _ => "" };
                return new AsmExpr { T = "ref", N = int.Parse(m.Groups[1].Value), Path = $"out.{m.Groups[2].Value}{suffix}" };
            }
            m = Regex.Match(lbl, @"^buf_(\d+)_(.+)$");
            if (m.Success) return new AsmExpr { T = "ref", N = int.Parse(m.Groups[1].Value), Path = $"out.{m.Groups[2].Value}.text" };
            m = Regex.Match(lbl, @"^str_(\d+)$");
            if (m.Success) return new AsmExpr { T = "str", Str = strByLabel.GetValueOrDefault($"str_{m.Groups[1].Value}", "") };
            return null;
        }

        AsmExpr? OperandSym(string op, SymState st)
        {
            if (AsmIsInt(op)) return new AsmExpr { T = "imm", V = ParseInt(op) };
            var m = Regex.Match(op, @"^\[(.+)\]$");
            if (m.Success) return LabelSym(m.Groups[1].Value.Trim());
            if (Regex.IsMatch(op, "^[a-z][a-z0-9]*$")) return st.Reg.GetValueOrDefault(op);
            return null;
        }

        string ValStr(AsmExpr? v)
        {
            if (v is null) return "0";
            switch (v.T)
            {
                case "imm": return v.V.ToString();
                case "ref": return $"${v.N}{(v.Path.Length > 0 ? "." + v.Path : "")}";
                case "str": return v.Str;
                case "neg": return $"(-{ValStr(v.E)})";
                case "bin": return $"({ValStr(v.L)} {v.Op} {ValStr(v.R)})";
                default: return "0";
            }
        }

        string? Interp(string t, SymState st)
        {
            var m = Regex.Match(t, @"^mov\s+([a-z][a-z0-9]*),\s*(.+)$");
            if (m.Success && !m.Groups[2].Value.StartsWith("qword"))
            {
                if (!RegOk.Contains(m.Groups[1].Value))
                    return Z("寄存器 {reg} 无法识别（超出规范子集）", new Dictionary<string, string> { ["reg"] = m.Groups[1].Value });
                var v = OperandSym(m.Groups[2].Value.Trim(), st);
                if (v is null) return Z("操作数 {op} 无法识别", new Dictionary<string, string> { ["op"] = m.Groups[2].Value });
                st.Reg[m.Groups[1].Value] = v;
                return null;
            }
            if (t == "push rax") { st.Stack.Push(st.Reg.GetValueOrDefault("rax") ?? Zero); return null; }
            if (t == "pop rax") { st.Reg["rax"] = st.Stack.TryPop(out var p) ? p : Zero; return null; }
            m = Regex.Match(t, @"^xor\s+([a-z][a-z0-9]*),\s*\1$");
            if (m.Success)
            {
                if (!RegOk.Contains(m.Groups[1].Value))
                    return Z("寄存器 {reg} 无法识别（超出规范子集）", new Dictionary<string, string> { ["reg"] = m.Groups[1].Value });
                st.Reg[m.Groups[1].Value] = Zero;
                return null;
            }
            m = Regex.Match(t, @"^lea\s+([a-z][a-z0-9]*),\s*\[(.+)\]$");
            if (m.Success)
            {
                if (!RegOk.Contains(m.Groups[1].Value))
                    return Z("寄存器 {reg} 无法识别（超出规范子集）", new Dictionary<string, string> { ["reg"] = m.Groups[1].Value });
                var v = LabelSym(m.Groups[2].Value.Trim());
                if (v is null) return Z("标签 {label} 无法识别", new Dictionary<string, string> { ["label"] = m.Groups[2].Value });
                st.Reg[m.Groups[1].Value] = v;
                return null;
            }
            m = Regex.Match(t, @"^imul\s+([a-z][a-z0-9]*),\s*([a-z][a-z0-9]*),\s*(.+)$");
            if (m.Success)
            {
                if (!RegOk.Contains(m.Groups[1].Value))
                    return Z("寄存器 {reg} 无法识别（超出规范子集）", new Dictionary<string, string> { ["reg"] = m.Groups[1].Value });
                var b = OperandSym(m.Groups[3].Value.Trim(), st);
                if (b is null) return Z("操作数 {op} 无法识别", new Dictionary<string, string> { ["op"] = m.Groups[3].Value });
                st.Reg[m.Groups[1].Value] = new AsmExpr { T = "bin", Op = "*", L = st.Reg.GetValueOrDefault(m.Groups[2].Value) ?? Zero, R = b };
                return null;
            }
            m = Regex.Match(t, @"^(add|sub|imul)\s+(?!rsp\b)([a-z][a-z0-9]*),\s*(.+)$");
            if (m.Success)
            {
                if (!RegOk.Contains(m.Groups[2].Value))
                    return Z("寄存器 {reg} 无法识别（超出规范子集）", new Dictionary<string, string> { ["reg"] = m.Groups[2].Value });
                var b = OperandSym(m.Groups[3].Value.Trim(), st);
                if (b is null) return Z("操作数 {op} 无法识别", new Dictionary<string, string> { ["op"] = m.Groups[3].Value });
                var op = m.Groups[1].Value == "imul" ? "*" : m.Groups[1].Value == "add" ? "+" : "-";
                st.Reg[m.Groups[2].Value] = new AsmExpr { T = "bin", Op = op, L = st.Reg.GetValueOrDefault(m.Groups[2].Value) ?? Zero, R = b };
                return null;
            }
            m = Regex.Match(t, @"^neg\s+([a-z][a-z0-9]*)$");
            if (m.Success)
            {
                if (!RegOk.Contains(m.Groups[1].Value))
                    return Z("寄存器 {reg} 无法识别（超出规范子集）", new Dictionary<string, string> { ["reg"] = m.Groups[1].Value });
                st.Reg[m.Groups[1].Value] = new AsmExpr { T = "neg", E = st.Reg.GetValueOrDefault(m.Groups[1].Value) ?? Zero };
                return null;
            }
            if (t == "cqo") return null;
            m = Regex.Match(t, @"^idiv\s+(.+)$");
            if (m.Success)
            {
                var b = OperandSym(m.Groups[1].Value.Trim(), st);
                if (b is null) return Z("操作数 {op} 无法识别", new Dictionary<string, string> { ["op"] = m.Groups[1].Value });
                var a = st.Reg.GetValueOrDefault("rax") ?? Zero;
                st.Reg["rax"] = new AsmExpr { T = "bin", Op = "/", L = a, R = b };
                st.Reg["rdx"] = new AsmExpr { T = "bin", Op = "%", L = a, R = b };
                return null;
            }
            m = Regex.Match(t, @"^mov\s+qword\s*\[rsp\+(0x[0-9a-f]+|\d+)\],\s*([a-z][a-z0-9]*)$");
            if (m.Success)
            {
                if (!RegOk.Contains(m.Groups[2].Value))
                    return Z("寄存器 {reg} 无法识别（超出规范子集）", new Dictionary<string, string> { ["reg"] = m.Groups[2].Value });
                st.Stk[Convert.ToInt32(m.Groups[1].Value, fromBase: 0)] = st.Reg.GetValueOrDefault(m.Groups[2].Value) ?? Zero;
                return null;
            }
            if (Regex.IsMatch(t, @"^(sub|add)\s+rsp,\s*(0x[0-9a-f]+|\d+)$")) return null;
            return Z("指令 {line} 无法识别", new Dictionary<string, string> { ["line"] = t });
        }

        SymState NewState() => new();

        static bool DefaultEqual(string txt, WinApiParam p)
        {
            var ds = FormatDef(p.Default);
            if (ds == txt) return true;
            if (ds == "0" && (txt == "0" || txt == "")) return true;
            return AsmIsInt(ds) && AsmIsInt(txt)
                && ParseInt(ds) == ParseInt(txt);
        }

        static string FormatDef(double def)
        {
            if (def == 0) return "0";
            if (def == Math.Floor(def) && Math.Abs(def) < 1e15) return ((long)def).ToString();
            return def.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }

        bool IsHardAnchor(string t) => Regex.IsMatch(t, @"^call\s") || t == "push rbx"
            || Regex.IsMatch(t, @"^\.L\d+_(loop|next|end|else):$")
            || Regex.IsMatch(t, @"^jmp\s+\.L\d+_(loop|next)$") || Regex.IsMatch(t, @"^mov\s*\[slot_")
            || t == "ret" || t == "pop rbx" || Regex.IsMatch(t, @"^mov\s+qword\s*\[rsp") || t == "dec rbx";

        int repTop = -1;   // enclosing loop label k (for break/continue validation)
        int callCount = 0;

        // (body | atom) hunt result
        (bool IsBody, int EvalStart, int CmpIdx, int JccIdx, int K, string Kind, string Jmp, int Next) HuntAtom(int j, int? knownK)
        {
            int? evalStart = null;
            for (int q = j; q < lines.Count; q++)
            {
                var t = lines[q].T;
                if (t.Length == 0) continue;
                if (Regex.IsMatch(t, @"^jmp\s+\.L\d+_then$")) continue;
                if (Regex.IsMatch(t, @"^\.L\d+_(then|chk_\d+):$")) continue;
                evalStart ??= q;
                if (Regex.IsMatch(t, @"^cmp\s") || Regex.IsMatch(t, @"^test\s+rax,\s*rax$"))
                {
                    int r = q + 1;
                    while (r < lines.Count && lines[r].T.Length == 0) r++;
                    if (r < lines.Count)
                    {
                        var m2 = Regex.Match(lines[r].T, @"^(j\w+)\s+\.L(\d+)_(else|end|then|chk_\d+)$");
                        if (m2.Success)
                        {
                            var k2 = int.Parse(m2.Groups[2].Value);
                            if (knownK is not null && k2 != knownK) return (true, 0, 0, 0, 0, "", "", 0);
                            return (false, evalStart.Value, q, r, k2, m2.Groups[3].Value, m2.Groups[1].Value, r + 1);
                        }
                    }
                    return (true, 0, 0, 0, 0, "", "", 0);
                }
                if (IsHardAnchor(t)) return (true, 0, 0, 0, 0, "", "", 0);
            }
            return (true, 0, 0, 0, 0, "", "", 0);
        }

        (int Q, string Type) FirstAnchor(int i)
        {
            for (int q = i; q < lines.Count; q++)
            {
                var t = lines[q].T;
                if (t.Length == 0) continue;
                if (Regex.IsMatch(t, @"^cmp\s") || Regex.IsMatch(t, @"^test\s+rax,\s*rax$")) return (q, "cond");
                if (Regex.IsMatch(t, @"^call\s")) return (q, "call");
                if (t == "push rbx") return (q, "repeat");
                if (Regex.IsMatch(t, @"^jmp\s+\.L\d+_(end|next)$")) return (q, "brk");
                if (Regex.IsMatch(t, @"^\.L\d+_") || t == "entry:") return (q, "label");
                if (t == "ret") return (q, "eof");
                if (Regex.IsMatch(t, @"^jmp\s")) return (q, "bad");
                if (Regex.IsMatch(t, @"^(mov|lea|xor|push|pop|add|sub|imul|neg|idiv|cqo)\b")) continue;
                return (q, "bad");
            }
            return (lines.Count, "eof");
        }

        string CondStrOf(List<Atom> atoms)
        {
            string AtomStr(Atom a) => $"{ValStr(a.L)} {a.Op} {ValStr(a.R)}";
            var groups = new List<(string Target, List<Atom> Atoms)>();
            foreach (var a in atoms)
            {
                if (groups.Count > 0 && groups[^1].Target == a.Target) groups[^1].Atoms.Add(a);
                else groups.Add((a.Target, new List<Atom> { a }));
            }
            return string.Join(" || ", groups.Select(g => string.Join(" && ", g.Atoms.Select(AtomStr))));
        }

        AsmResult? ParseCallStmt(int i, out ProgNode node, out int idx)
        {
            node = new ProgNode(); idx = i;
            var st = NewState();
            int j = i;
            string? api = null;
            for (; j < lines.Count; j++)
            {
                var t = lines[j].T;
                if (t.Length == 0) continue;
                var m = Regex.Match(t, @"^call\s+(\w+)$");
                if (m.Success) { api = m.Groups[1].Value; j++; break; }
                var e = Interp(t, st);
                if (e is not null) { node = new ProgNode(); idx = j; return Err(lines[j].Ln, t, e); }
            }
            if (api is null) return Err(lines[i].Ln, lines[i].T, Z("调用语句缺少 call 指令"));
            while (j < lines.Count && lines[j].T.Length == 0) j++;
            if (j < lines.Count && Regex.IsMatch(lines[j].T, @"^(add|sub)\s+rsp,")) j++;
            while (j < lines.Count && lines[j].T.Length == 0) j++;
            if (j >= lines.Count) return Err(lines[i].Ln, lines[i].T, Z("call 之后缺少 mov [slot_N], rax"));
            var mm = Regex.Match(lines[j].T, @"^mov\s*\[slot_(\d+)\],\s*rax$");
            if (!mm.Success) return Err(lines[j].Ln, lines[j].T, Z("call 之后缺少 mov [slot_N], rax"));
            var n = int.Parse(mm.Groups[1].Value);
            if (n != callCount + 1)
                return Err(lines[j].Ln, lines[j].T, Z("slot 编号应为 {want}，却是 {got}",
                    new Dictionary<string, string> { ["want"] = (callCount + 1).ToString(), ["got"] = n.ToString() }));
            callCount++;
            var module = modBySlot.GetValueOrDefault($"mod_{n}") ?? "";
            var spec = specOf(api, module.Length > 0 ? module : null);
            if (spec is null)
                return Err(lines[j].Ln, lines[j].T, Z("{api} 不在白名单或动态库中", new Dictionary<string, string> { ["api"] = api }));
            var syms = new[] { "rcx", "rdx", "r8", "r9" }.Select(r => st.Reg.GetValueOrDefault(r)).ToArray();
            var pars = spec.Params;
            var args = new Dictionary<string, string>();
            for (int ix = 0; ix < pars.Length; ix++)
            {
                var p = pars[ix];
                var v = ix < 4 ? syms[ix] : st.Stk.GetValueOrDefault(0x20 + 8 * (ix - 4));
                if (v is null)
                    return Err(lines[j].Ln, lines[j].T, Z("第 {i} 个参数（{name}）缺少装载指令",
                        new Dictionary<string, string> { ["i"] = (ix + 1).ToString(), ["name"] = p.Name }));
                if (IsAutoParam(p)) continue;
                var txt = ValStr(v);
                if (!DefaultEqual(txt, p)) args[p.Name] = txt;
            }
            node = new ProgNode { Kind = "call", Api = api };
            if (module.Length > 0) node.Module = module;
            foreach (var (k2, v2) in args) node.Args[k2] = v2;
            idx = j + 1;
            return null;
        }

        AsmResult? ParseIfStmt(int i, out ProgNode node, out int idx)
        {
            node = new ProgNode { Kind = "if" }; idx = i;
            var atoms = new List<Atom>();
            int j = i, k = -1;
            for (;;)
            {
                var h = HuntAtom(j, k == -1 ? null : k);
                if (h.IsBody) break;
                var st = NewState();
                for (int q = h.EvalStart; q < h.CmpIdx; q++)
                {
                    var t = lines[q].T;
                    if (t.Length == 0) continue;
                    var e = Interp(t, st);
                    if (e is not null) return Err(lines[q].Ln, t, e);
                }
                var cmpT = lines[h.CmpIdx].T;
                var mm = Regex.Match(cmpT, @"^cmp\s+(.+),\s*(.+)$");
                AsmExpr l, r;
                if (mm.Success)
                {
                    l = OperandSym(mm.Groups[1].Value.Trim(), st) ?? Zero;
                    r = OperandSym(mm.Groups[2].Value.Trim(), st) ?? Zero;
                    if (OperandSym(mm.Groups[1].Value.Trim(), st) is null || OperandSym(mm.Groups[2].Value.Trim(), st) is null)
                        return Err(lines[h.CmpIdx].Ln, cmpT, Z("比较的操作数无法识别"));
                }
                else
                {
                    l = st.Reg.GetValueOrDefault("rax") ?? Zero;
                    r = Zero;
                }
                var opMap = new Dictionary<string, string>
                {
                    ["je"] = "==", ["jne"] = "!=", ["jl"] = "<", ["jle"] = "<=", ["jg"] = ">", ["jge"] = ">=",
                    ["jb"] = "<", ["jae"] = ">=", ["jbe"] = "<=", ["ja"] = ">", ["jnae"] = "<", ["jnb"] = ">=", ["jnbe"] = ">", ["jna"] = "<=",
                };
                if (!opMap.TryGetValue(h.Jmp, out var direct))
                    return Err(lines[h.JccIdx].Ln, lines[h.JccIdx].T, Z("无法识别的跳转助记符 {jmp}", new Dictionary<string, string> { ["jmp"] = h.Jmp }));
                atoms.Add(new Atom
                {
                    // code generation jumps when the condition is false; atom truth = the fall-through condition
                    Op = InvertCmp(direct),
                    L = l, R = r,
                    Target = $".L{h.K}_{h.Kind}",
                });
                if (k == -1) k = h.K;
                j = h.Next;
            }
            if (atoms.Count == 0)
                return Err(lines[i].Ln, lines[i].T, Z("条件结构缺失（cmp/test + jcc）"));
            // skip the structural markers of || forms
            while (j < lines.Count)
            {
                var t = lines[j].T;
                if (t.Length == 0 || Regex.IsMatch(t, @"^jmp\s+\.L\d+_then$") || Regex.IsMatch(t, @"^\.L\d+_(then|chk_\d+):$")) { j++; continue; }
                break;
            }
            var stop1 = $".L{k}_else:";
            var stop2 = $".L{k}_end:";
            var stop3 = $"jmp .L{k}_end";
            var b1 = ParseBlock(j, t => t == stop1 || t == stop2 || t == stop3, out var idx1, out var err1);
            if (err1 is not null) return err1;
            node = new ProgNode { Kind = "if", Cond = CondStrOf(atoms) };
            node.Body.AddRange(b1);
            var ix1 = idx1;
            var stopT = ix1 < lines.Count ? lines[ix1].T : "";
            if (stopT == stop1)
            {
                var b2 = ParseBlock(ix1 + 1, t => t == stop2, out var idx2, out var err2);
                if (err2 is not null) return err2;
                node.Else.AddRange(b2);
                ix1 = idx2;
                if (ix1 < lines.Count && lines[ix1].T == stop2) ix1++;
                else return Err(ix1 < lines.Count ? lines[ix1].Ln : ix1, ix1 < lines.Count ? lines[ix1].T : "", Z("缺少 .Lk_end 收尾"));
            }
            else if (stopT == stop3)
            {
                ix1++;
                while (ix1 < lines.Count && lines[ix1].T.Length == 0) ix1++;
                if (ix1 < lines.Count && lines[ix1].T == stop1)
                {
                    var b2 = ParseBlock(ix1 + 1, t => t == stop2, out var idx2, out var err2);
                    if (err2 is not null) return err2;
                    node.Else.AddRange(b2);
                    ix1 = idx2;
                    if (ix1 < lines.Count && lines[ix1].T == stop2) ix1++;
                    else return Err(ix1 < lines.Count ? lines[ix1].Ln : ix1, ix1 < lines.Count ? lines[ix1].T : "", Z("缺少 .Lk_end 收尾"));
                }
                else if (ix1 < lines.Count && lines[ix1].T == stop2) ix1++;
                else return Err(ix1 < lines.Count ? lines[ix1].Ln : ix1, ix1 < lines.Count ? lines[ix1].T : "", Z("条件块未闭合"));
            }
            else if (stopT == stop2)
            {
                ix1++;
            }
            else
            {
                return Err(ix1 < lines.Count ? lines[ix1].Ln : ix1, ix1 < lines.Count ? lines[ix1].T : "", Z("条件块未闭合"));
            }
            idx = ix1;
            return null;
        }

        AsmResult? ParseRepeatStmt(int i, out ProgNode node, out int idx)
        {
            node = new ProgNode { Kind = "repeat" }; idx = i;
            var st = NewState();
            int j = i + 1, loopIdx = -1;
            for (; j < lines.Count; j++)
            {
                var t = lines[j].T;
                if (t.Length == 0) continue;
                if (Regex.IsMatch(t, @"^\.L\d+_loop:$")) { loopIdx = j; break; }
                var e = Interp(t, st);
                if (e is not null) return Err(lines[j].Ln, t, e);
            }
            if (loopIdx < 0) return Err(lines[i].Ln, lines[i].T, Z("push rbx 之后缺少 .Lk_loop 循环头"));
            var k = int.Parse(Regex.Match(lines[loopIdx].T, @"^\.L(\d+)_loop:$").Groups[1].Value);
            if (!st.Reg.ContainsKey("rbx")) return Err(lines[loopIdx].Ln, lines[loopIdx].T, Z("循环计数缺少 mov rbx, …"));
            var times = ValStr(st.Reg["rbx"]);
            j = loopIdx + 1;
            while (j < lines.Count && lines[j].T.Length == 0) j++;
            if (j >= lines.Count || lines[j].T != "test rbx, rbx")
                return Err(j < lines.Count ? lines[j].Ln : j, j < lines.Count ? lines[j].T : "", Z("循环头缺少 test rbx, rbx"));
            j++;
            while (j < lines.Count && lines[j].T.Length == 0) j++;
            if (j >= lines.Count || lines[j].T != $"je .L{k}_end")
                return Err(j < lines.Count ? lines[j].Ln : j, j < lines.Count ? lines[j].T : "", Z("循环头缺少 je .Lk_end"));
            var savedTop = repTop;
            repTop = k;
            var b = ParseBlock(j + 1, t => t == $".L{k}_next:", out var bIdx, out var bErr);
            repTop = savedTop;
            if (bErr is not null) return bErr;
            var ix1 = bIdx;
            if (ix1 < lines.Count && lines[ix1].T == $".L{k}_next:") ix1++;
            string[] expect = { "dec rbx", $"jmp .L{k}_loop", $".L{k}_end:", "pop rbx" };
            foreach (var want in expect)
            {
                while (ix1 < lines.Count && lines[ix1].T.Length == 0) ix1++;
                if (ix1 >= lines.Count || lines[ix1].T != want)
                    return Err(ix1 < lines.Count ? lines[ix1].Ln : ix1, ix1 < lines.Count ? lines[ix1].T : "",
                        Z("循环尾结构破损，应为 {want}", new Dictionary<string, string> { ["want"] = want }));
                ix1++;
            }
            node = new ProgNode { Kind = "repeat", Times = times };
            node.Body.AddRange(b);
            idx = ix1;
            return null;
        }

        List<ProgNode> ParseBlock(int startIdx, Func<string, bool>? stopTest, out int idx, out AsmResult? err)
        {
            var nodes = new List<ProgNode>();
            err = null;
            int i = startIdx;
            for (;;)
            {
                while (i < lines.Count && lines[i].T.Length == 0) i++;
                if (i >= lines.Count) { idx = i; return nodes; }
                var t = lines[i].T;
                if (Regex.IsMatch(t, @"^(entry:|ret|BITS\b.*|default\b.*|section\b.*|align\b.*|global\b.*)$")) { i++; continue; }
                if (Regex.IsMatch(t, @"^[\w.]+:\s*(dq|du|dw|times)\b")) { i++; continue; }
                if (Regex.IsMatch(t, @"^\.L\d+_(loop|next|end|then|else|chk_\d+):$"))
                {
                    if (stopTest is not null && stopTest(t)) { idx = i; return nodes; }
                    err = Err(lines[i].Ln, t, Z("意外的标签 {label}（块未按规范闭合）", new Dictionary<string, string> { ["label"] = t }));
                    idx = i;
                    return nodes;
                }
                if (stopTest is not null && stopTest(t)) { idx = i; return nodes; }
                var anc = FirstAnchor(i);
                if (anc.Type == "eof")
                {
                    if (anc.Q > i)
                    {
                        err = Err(lines[i].Ln, t, Z("语句不完整（超出积木可还原的规范子集）"));
                        idx = i;
                        return nodes;
                    }
                    idx = anc.Q;
                    return nodes;
                }
                if (anc.Type == "bad")
                {
                    err = Err(lines[anc.Q].Ln, lines[anc.Q].T, Z("无法识别的语句（超出积木可还原的规范子集）"));
                    idx = i;
                    return nodes;
                }
                if (anc.Type == "label")
                {
                    err = Err(lines[anc.Q].Ln, lines[anc.Q].T, Z("意外的标签/指令"));
                    idx = i;
                    return nodes;
                }
                if (anc.Type == "brk")
                {
                    var m = Regex.Match(lines[anc.Q].T, @"^jmp\s+\.L(\d+)_(end|next)$");
                    if (int.Parse(m.Groups[1].Value) != repTop)
                    {
                        err = Err(lines[anc.Q].Ln, lines[anc.Q].T, Z("break/continue 指向的循环不在当前嵌套内"));
                        idx = i;
                        return nodes;
                    }
                    nodes.Add(new ProgNode { Kind = m.Groups[2].Value == "end" ? "break" : "continue", Uid = 0 });
                    i = anc.Q + 1;
                    continue;
                }
                ProgNode nd;
                int nx;
                AsmResult? r;
                if (anc.Type == "cond") r = ParseIfStmt(i, out nd, out nx);
                else if (anc.Type == "call") r = ParseCallStmt(i, out nd, out nx);
                else r = ParseRepeatStmt(i, out nd, out nx);
                if (r is not null) { err = r; idx = i; return nodes; }
                nodes.Add(nd);
                i = nx;
            }
        }

        var top = ParseBlock(0, null, out _, out var topErr);
        if (topErr is not null) return topErr;
        return new AsmResult { Ok = true, Program = top };
    }
}
