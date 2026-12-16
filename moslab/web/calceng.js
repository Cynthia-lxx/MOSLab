/* Calculator engine (plan-refs E4, refs-calculator.md): a faithful port of
 * the Windows Calculator CalcManager semantics — the command-code state
 * machine with the precedence double-stack — not an expression parser.
 *
 * Every key press is one command consumed in order:
 * - binary ops reduce the op stack while the stack top binds tighter or
 *   equal (left associativity, the m_nPrecOp/m_precedenceVals pair);
 * - parens are stack markers; = unwinds level by level;
 * - % is context-dependent (scifunc.cpp:98-111): under × or ÷ it is Y/100,
 *   otherwise X·Y/100;
 * - consecutive binary ops replace the pending one (scicomm.cpp:209-230);
 * - repeated = replays the last binary op (standard-mode behavior);
 * - programmer mode keeps values lossless in BigInt and truncates only at
 *   display/bitwise time (TruncateNumForIntMath semantics); ± rejection when
 *   the sign flip escapes the current width (CalcInput.cpp:28-57).
 *
 * Pure module: no DOM, no browser globals — unit-testable from node.
 */

const PREC = {
    add: 2, sub: 2,
    mul: 3, div: 3, mod: 3, lsh: 3, rsh: 3,
    and: 1, or: 0, xor: 0,
};

export const RADIX_DIGITS = "0123456789ABCDEF";

export class CalcError extends Error {
    constructor(code) {
        super(code);
        this.code = code;   // "div_zero" | "invalid_input" | "overflow"
    }
}

export class CalcEngine {
    constructor() {
        this.reset("std");
        // error-state machine: once a CalcError is raised the engine latches
        // the code and ignores every command except CE/C (CalcManager does
        // the same: the display freezes until the user clears)
        for (const m of ["digit", "point", "backspace", "signToggle",
            "binary", "leftParen", "rightParen", "equals", "percent",
            "unary", "memStore", "memAdd", "memRecall"]) {
            const orig = this[m];
            this[m] = (...a) => {
                if (this.error) return undefined;
                try {
                    return orig.apply(this, a);
                } catch (err) {
                    if (err instanceof CalcError) {
                        this.error = err.code;
                        this.acc = false;
                        return undefined;
                    }
                    throw err;
                }
            };
        }
    }

    reset(mode) {
        this.mode = mode;                 // "std" | "prog"
        this.bits = 64;                   // programmer width
        this.radix = 10;                  // programmer radix
        this.X = 0;                       // committed current value (Number | BigInt)
        this.display = "0";               // main display string
        this.acc = false;                 // actively typing a number
        this.neg = false;                 // std-mode sign during typing
        this.opStack = [];                // pending ops, parens as {paren:true}
        this.valStack = [];               // left operands
        this.parenCount = 0;
        this.expr = [];                   // expression line tokens
        this.error = null;
        this.lastOp = null;               // repeated-equals state
        this.lastOperand = null;
        this.pendingOperand = false;      // an operand is committed, next binary replaces
        this.memory = [];
    }

    /* ------------------------------------------------------------- display */

    fmt(v) {
        if (this.mode === "prog") return this.fmtProg(v);
        return fmtFloat(v);
    }

    fmtProg(v) {
        const u = truncUnsigned(v, this.bits);
        const w = BigInt(this.bits);
        if (this.radix === 10) {
            // DEC shows the signed two's-complement reading
            const s = u >= (1n << (w - 1n)) ? u - (1n << w) : u;
            return s.toString();
        }
        if (this.radix === 16) return group(u.toString(16).toUpperCase(), 4);
        if (this.radix === 8) return group(u.toString(8), 3);
        return group(u.toString(2), 4);
    }

    parse(s) {
        if (this.mode === "prog") {
            s = String(s || "0").replace(/[ \u202f,]/g, "");
            if (!s || s === "-") return 0n;
            const neg = s.startsWith("-");
            const body = neg ? s.slice(1) : s;
            let v;
            try {
                v = BigInt((neg ? "-" : "") + (this.radix === 16 ? "0x" + body
                    : this.radix === 8 ? "0o" + body
                    : this.radix === 2 ? "0b" + body : body));
            } catch {
                throw new CalcError("invalid_input");
            }
            return v;
        }
        const v = parseFloat(s);
        if (!isFinite(v)) throw new CalcError("invalid_input");
        return v;
    }

    /* ----------------------------------------------------------- commands */

    digit(d) {
        this.guardError();
        const ch = RADIX_DIGITS[d];
        if (this.mode === "prog") {
            const max = this.radix === 10 ? d <= 9 : d < this.radix;
            if (!max) return;
        }
        if (!this.acc) {
            this.display = "0";
            this.acc = true;
            this.pendingOperand = true;
        }
        if (this.display === "0") this.display = "";
        if (this.display.length >= (this.mode === "prog" ? 64 : 32)) return;
        this.display += ch;
    }

    point() {
        this.guardError();
        if (this.mode === "prog") return;   // fixed-point integers only
        if (!this.acc) {
            this.display = "0.";
            this.acc = true;
            this.pendingOperand = true;
            return;
        }
        if (!this.display.includes(".")) this.display += ".";
    }

    backspace() {
        this.guardError();
        if (!this.acc) return;
        this.display = this.display.slice(0, -1);
        if (!this.display || this.display === "-") this.display = "0";
    }

    signToggle() {
        this.guardError();
        if (this.mode === "prog") {
            // CalcInput.cpp:28-57 — the flip is rejected when it escapes the
            // signed range of the width (byte: -128 ↔ 128); state is kept
            const v = this.acc ? this.parse(this.display) : this.X;
            const cand = -v;
            const w = BigInt(this.bits);
            if (cand < -(1n << (w - 1n)) || cand > (1n << (w - 1n)) - 1n) return;
            this.X = cand;
            this.acc = false;
            this.display = this.fmt(cand);
            return;
        }
        if (this.acc) {
            this.display = this.display.startsWith("-")
                ? this.display.slice(1) : "-" + this.display;
        } else {
            this.X = -this.X;
            this.display = fmtFloat(this.X);
        }
    }

    binary(op) {
        this.guardError();
        op = OP_ALIAS[op] || op;
        const y = this.acc ? this.parse(this.display) : this.X;
        // a second op with no operand typed since replaces the pending one
        // (scicomm.cpp:209-230)
        const top = this.opStack[this.opStack.length - 1];
        if (top && !top.paren && this.pendingOperand === false) {
            this.opStack[this.opStack.length - 1] = { op };
            this.expr[this.expr.length - 1] = OP_SYMBOL[op];
            this.acc = false;
            return;
        }
        this.X = y;   // commit the typed operand, reduceTo folds against it
        this.reduceTo(op);
        this.valStack.push(this.X);
        this.opStack.push({ op });
        // keep the typed text in the expression line (the programmer-mode
        // signed view of the committed value would misread what was entered)
        this.expr.push(this.renderInput(), OP_SYMBOL[op]);
        this.acc = false;
        this.display = this.fmt(y);
        this.pendingOperand = false;
        this.lastOp = null;
        this.lastOperand = null;
    }

    rightParen() {
        this.guardError();
        if (!this.parenCount) return;
        if (this.acc || this.opStack.length && this.opStack.length > this.valStack.length) {
            const y = this.acc ? this.parse(this.display) : this.X;
            this.reduceTop(y);
        }
        for (let i = this.opStack.length - 1; i >= 0; i--) {
            if (this.opStack[i].paren) {
                this.opStack.splice(i, 1);
                break;
            }
        }
        this.parenCount--;
        this.expr.push(this.renderInput(), ")");
        this.acc = false;
    }

    leftParen() {
        this.guardError();
        this.opStack.push({ paren: true });
        this.parenCount++;
        this.expr.push("(");
        this.acc = false;
        this.display = "0";
    }

    equals() {
        this.guardError();
        const y = this.acc ? this.parse(this.display) : this.X;
        // repeated = replays the last binary op (standard-mode behavior)
        if (!this.opStack.length && this.lastOp) {
            this.expr.push(this.renderInput(), OP_SYMBOL[this.lastOp]);
            this.X = this.binop(this.lastOp, y, this.lastOperand);
            this.expr.push("=");
            this.acc = false;
            this.display = this.fmt(this.X);
            return this.X;
        }
        if (this.opStack.length) {
            this.expr.push(this.renderInput(), "=");
            this.X = y;   // fold the currently typed operand in first
            // unwind everything (parens included); remember the outermost
            // applied pair for the repeated-equals replay
            while (this.opStack.length) {
                if (this.opStack[this.opStack.length - 1].paren) {
                    this.opStack.pop();
                    this.parenCount--;
                    continue;
                }
                const o = this.opStack.pop();
                const a = this.valStack.pop();
                this.lastOp = o.op;
                this.lastOperand = this.X;
                this.X = this.binop(o.op, a, this.X);
            }
            this.acc = false;
            this.display = this.fmt(this.X);
            return this.X;
        }
        this.X = y;
        this.acc = false;
        this.expr.push(this.renderInput(), "=");
        this.display = this.fmt(this.X);
        return this.X;
    }

    percent() {
        this.guardError();
        if (this.mode === "prog") return;   // % is a float-mode sugar
        const y = this.acc ? this.parse(this.display) : this.X;
        const top = this.opStack[this.opStack.length - 1];
        let r;
        if (top && !top.paren) {
            r = this.X * y / 100;              // X·Y/100 in both contexts
            if (top.op === "mul" || top.op === "div") {
                this.opStack.pop();            // ×/÷ folds immediately
                this.valStack.pop();
            }
        } else {
            r = y / 100;
        }
        this.expr.push(this.renderInput());
        this.X = r;
        this.acc = false;
        this.display = fmtFloat(r);
        this.pendingOperand = false;
    }

    unary(kind) {
        this.guardError();
        const v = this.acc ? this.parse(this.display) : this.X;
        let r;
        if (kind === "sqrt") {
            if (this.mode === "prog") {
                const u = truncUnsigned(v, this.bits);
                r = isqrt(u);
            } else {
                if (v < 0) throw new CalcError("invalid_input");
                r = Math.sqrt(v);
            }
        } else if (kind === "sqr") {
            r = this.mode === "prog"
                ? truncUnsigned(v * v, this.bits) : v * v;
        } else if (kind === "inv") {
            if (v === 0 || v === 0n) throw new CalcError("div_zero");
            r = this.mode === "prog"
                ? truncUnsigned(1n / v, this.bits) : 1 / v;
        }
        this.expr.push(this.renderInput());
        this.X = r;
        this.acc = false;
        this.display = this.fmt(r);
        return r;
    }

    clearEntry() {
        if (this.error) { this.error = null; }
        this.display = "0";
        this.acc = false;
    }

    clear() {
        this.display = "0";
        this.acc = false;
        this.neg = false;
        this.opStack = [];
        this.valStack = [];
        this.parenCount = 0;
        this.expr = [];
        this.error = null;
        this.lastOp = null;
        this.lastOperand = null;
    }

    setMode(mode) {
        this.clear();
        this.mode = mode;
    }

    setBits(b) { this.bits = b; }
    setRadix(r) {
        // radix switch re-renders the same committed value (the sciset.cpp
        // re-interpretation lives in fmtProg via the two's-complement view)
        this.radix = r;
        if (!this.acc) this.display = this.fmt(this.X);
        else this.display = this.renderInput();
    }

    /* ------------------------------------------------------------- memory */

    memory = [];

    memStore() {
        const v = this.acc ? this.parse(this.display) : this.X;
        this.memory.unshift(v);
    }

    memAdd(sub) {
        const v = this.acc ? this.parse(this.display) : this.X;
        if (!this.memory.length) this.memory.unshift(sub ? -v : v);
        else this.memory[0] = this.memory[0] + (sub ? -v : v);
    }

    memRecall() {
        if (!this.memory.length) return;
        const v = this.memory[0];
        this.guardError();
        this.display = this.mode === "prog" ? v.toString(10) : fmtFloat(v);
        this.acc = true;
    }

    memClear() { this.memory = []; }

    /* ------------------------------------------------------------ helpers */

    guardError() {
        if (this.error) throw new CalcError(this.error);
    }

    renderInput() {
        return this.acc ? this.display : this.fmt(this.X);
    }

    binop(op, a, b) {
        if (this.mode === "prog") {
            const ua = truncUnsigned(a, this.bits);
            const ub = truncUnsigned(b, this.bits);
            const w = BigInt(this.bits);
            let r;
            switch (op) {
                case "add": r = ua + ub; break;
                case "sub": r = ua - ub; break;
                case "mul": r = ua * ub; break;
                case "div": if (ub === 0n) throw new CalcError("div_zero"); r = ua / ub; break;
                case "mod": if (ub === 0n) throw new CalcError("div_zero"); r = ua % ub; break;
                case "and": r = ua & ub; break;
                case "or": r = ua | ub; break;
                case "xor": r = ua ^ ub; break;
                case "lsh": r = ua << (ub % w); break;
                case "rsh": r = ua >> (ub % w); break;
                default: throw new CalcError("invalid_input");
            }
            return BigInt.asUintN(this.bits, r);
        }
        switch (op) {
            case "add": return a + b;
            case "sub": return a - b;
            case "mul": return a * b;
            case "div": if (b === 0) throw new CalcError("div_zero"); return a / b;
            default: throw new CalcError("invalid_input");
        }
    }

    reduceTo(op) {
        while (this.opStack.length && !this.opStack[this.opStack.length - 1].paren
               && PREC[this.opStack[this.opStack.length - 1].op] >= PREC[op]) {
            const o = this.opStack.pop();
            const a = this.valStack.pop();
            this.X = this.binop(o.op, a, this.X);
        }
    }

    reduceTop(y) {
        // fold the operand y into the pending op at the current paren level
        while (this.opStack.length && !this.opStack[this.opStack.length - 1].paren) {
            const o = this.opStack.pop();
            const a = this.valStack.pop();
            this.X = this.binop(o.op, a, y);
        }
    }

    snapshot() {
        return {
            display: this.display, expr: this.expr.join(" "),
            error: this.error, parenCount: this.parenCount,
            mode: this.mode, radix: this.radix, bits: this.bits,
            mem: this.memory.map((v) => String(v)),
        };
    }
}

/* ----------------------------------------------------------------- utils */

export const OP_SYMBOL = {
    add: "+", sub: "−", mul: "×", div: "÷", mod: "Mod",
    and: "AND", or: "OR", xor: "XOR", lsh: "Lsh", rsh: "Rsh",
};

/* key-cap glyphs accepted wherever an internal op name is expected */
export const OP_ALIAS = {
    "+": "add", "-": "sub", "−": "sub", "×": "mul", "*": "mul",
    "÷": "div", "/": "div", "%": "mod",
};

function group(s, n) {
    return s.replace(new RegExp(`\\B(?=(.{${n}})+$)`, "g"), " ");
}

function groupClean(s) {
    // strip grouping from a typed-in string, re-apply
    const raw = s.replace(/[ \u202f]/g, "");
    return raw;
}

export function fmtFloat(v) {
    if (v === 0) return "0";
    const a = Math.abs(v);
    if (a >= 1e16 || a < 1e-14) {
        let s = v.toExponential(12);
        s = s.replace(/(\.\d*?)0+e/, "$1e").replace(/\.e/, "e");
        return s;
    }
    return String(parseFloat(v.toPrecision(15)));
}

export function truncUnsigned(v, bits) {
    return BigInt.asUintN(Number(bits),
        typeof v === "bigint" ? v : BigInt(Math.trunc(Number(v))));
}

function isqrt(n) {
    if (n < 2n) return n;
    let x = 1n << (BigInt(n.toString(2).length + 1) >> 1n);
    for (;;) {
        const y = (x + n / x) >> 1n;
        if (y >= x) return x;
        x = y;
    }
}
