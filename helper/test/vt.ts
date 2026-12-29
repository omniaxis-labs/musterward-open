/**
 * A very small terminal for tests: it understands only what the helper's
 * dashboard writes (cursor moves, erase line and screen, the scrolling
 * region, save and restore of the cursor, colours, which it ignores) and
 * keeps the screen as plain text, so a test can read what a person would
 * see. Lines scrolled off the top of a region that starts at row 1 go to
 * the scrollback, as in real terminals; anything else scrolled off is lost.
 */

const ESC = "\u001b";

export class VirtualTerminal {
	columns: number;
	rows: number;
	screen: string[][];
	scrollback: string[] = [];
	row = 0;
	col = 0;
	top = 0;
	bottom: number;
	saved: [number, number] = [0, 0];
	cursorShown = true;
	/** Every write, in order, for checks on what was sent. */
	writes: string[] = [];
	#resize: Array<() => void> = [];

	constructor(columns = 80, rows = 24) {
		this.columns = columns;
		this.rows = rows;
		this.bottom = rows - 1;
		this.screen = Array.from({ length: rows }, () => this.blank());
	}

	private blank(): string[] {
		return Array.from({ length: this.columns }, () => " ");
	}

	on(event: "resize", cb: () => void): void {
		if (event === "resize") this.#resize.push(cb);
	}

	off(event: "resize", cb: () => void): void {
		if (event === "resize") this.#resize = this.#resize.filter((f) => f !== cb);
	}

	/** Changes the size the way a terminal window does, then says so. */
	resize(columns: number, rows: number): void {
		const old = this.screen;
		this.columns = columns;
		this.rows = rows;
		this.screen = Array.from({ length: rows }, (_, r) => {
			const line = this.blank();
			for (let c = 0; c < columns; c++) line[c] = old[r]?.[c] ?? " ";
			return line;
		});
		this.top = 0;
		this.bottom = rows - 1;
		this.row = Math.min(this.row, rows - 1);
		this.col = Math.min(this.col, columns - 1);
		for (const f of this.#resize) f();
	}

	private lineFeed(): void {
		if (this.row === this.bottom) {
			const gone = this.screen.splice(this.top, 1)[0] ?? this.blank();
			if (this.top === 0) this.scrollback.push(gone.join("").trimEnd());
			this.screen.splice(this.bottom, 0, this.blank());
		} else if (this.row < this.rows - 1) this.row++;
	}

	write(s: string): boolean {
		this.writes.push(s);
		let i = 0;
		while (i < s.length) {
			const ch = s[i] as string;
			if (ch === ESC) {
				i = this.escape(s, i);
				continue;
			}
			if (ch === "\r") this.col = 0;
			else if (ch === "\n") this.lineFeed();
			else if (ch === "\b") this.col = Math.max(0, this.col - 1);
			else {
				if (this.col >= this.columns) {
					this.col = 0;
					this.lineFeed();
				}
				const line = this.screen[this.row] as string[];
				line[this.col] = ch;
				this.col++;
			}
			i++;
		}
		return true;
	}

	private escape(s: string, i: number): number {
		const next = s[i + 1];
		if (next === "7") {
			this.saved = [this.row, this.col];
			return i + 2;
		}
		if (next === "8") {
			[this.row, this.col] = this.saved;
			return i + 2;
		}
		if (next !== "[") return i + 2;
		let j = i + 2;
		let params = "";
		while (j < s.length && /[0-9;?]/.test(s[j] as string)) params += s[j++];
		const final = s[j];
		const nums = params
			.replace("?", "")
			.split(";")
			.map((p) => (p === "" ? Number.NaN : Number(p)));
		const n = (k: number, d: number) =>
			Number.isFinite(nums[k]) ? (nums[k] as number) : d;
		switch (final) {
			case "H":
				this.row = Math.min(this.rows - 1, n(0, 1) - 1);
				this.col = Math.min(this.columns - 1, n(1, 1) - 1);
				break;
			case "K":
				if (n(0, 0) === 2) this.screen[this.row] = this.blank();
				else {
					const line = this.screen[this.row] as string[];
					for (let c = this.col; c < this.columns; c++) line[c] = " ";
				}
				break;
			case "J":
				if (n(0, 0) === 2)
					this.screen = Array.from({ length: this.rows }, () => this.blank());
				else {
					const line = this.screen[this.row] as string[];
					for (let c = this.col; c < this.columns; c++) line[c] = " ";
					for (let r = this.row + 1; r < this.rows; r++)
						this.screen[r] = this.blank();
				}
				break;
			case "r":
				this.top = n(0, 1) - 1;
				this.bottom = n(1, this.rows) - 1;
				this.row = 0;
				this.col = 0;
				break;
			case "h":
				if (params === "?25") this.cursorShown = true;
				break;
			case "l":
				if (params === "?25") this.cursorShown = false;
				break;
			default:
				// Colours and anything else change nothing on a plain-text screen.
				break;
		}
		return j + 1;
	}

	/** The screen as text, one string per row, trailing spaces cut. */
	text(): string[] {
		return this.screen.map((l) => l.join("").trimEnd());
	}
}
