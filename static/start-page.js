/* Formula-bar typing flourish. The real headline (h2) stays static for
   assistive tech / no-JS / SEO; only the aria-hidden formula-bar mirror
   animates, and only when the user allows motion. */
(function () {
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var fx = document.getElementById('ec-fx-value');
  if (!fx) return;
  var text = fx.textContent;
  fx.textContent = '';
  fx.classList.add('ec-formulabar__value--typing');
  var i = 0;
  var tick = function () {
    fx.textContent = text.slice(0, ++i);
    if (i < text.length) setTimeout(tick, 34);
    else fx.classList.remove('ec-formulabar__value--typing');
  };
  setTimeout(tick, 350);
})();

/* Spreadsheet import: drop or browse a .csv/.ods/.xlsx, PUT it to ./_/:id,
   then open the new sheet. Multi-sheet workbooks become id.1..id.N plus a
   TOC room at ./=id. (xlsx2socialcalc.js portion (C) 2014 SheetJS,
   Apache 2.0.) */
var rABS = typeof FileReader !== "undefined" && typeof FileReader.prototype !== "undefined" && typeof FileReader.prototype.readAsBinaryString !== "undefined";
function fixdata(data) {
	var o = "", l = 0, w = 10240;
	for(; l<data.byteLength/w; ++l)
		o+=String.fromCharCode.apply(null,new Uint8Array(data.slice(l*w,l*w+w)));
	o+=String.fromCharCode.apply(null, new Uint8Array(data.slice(o.length)));
	return o;
}

function utf8TextFromPayload(data) {
	if (data instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(data);
	var bytes = new Uint8Array(data.length);
	for (var i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
	return new TextDecoder('utf-8').decode(bytes);
}

function isZipPayload(data) {
	if (data instanceof ArrayBuffer) {
		if (data.byteLength < 4) return false;
		var bytes = new Uint8Array(data, 0, 4);
		return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
	}
	return data.length >= 4 &&
		data.charCodeAt(0) === 0x50 &&
		data.charCodeAt(1) === 0x4b &&
		data.charCodeAt(2) === 0x03 &&
		data.charCodeAt(3) === 0x04;
}

function isCsvCandidate(file, data) {
	if (isZipPayload(data)) return false;
	return file.type === 'text/csv' || /\.csv$/i.test(file.name);
}

// cb is typically process_wb
function xlsxworker(data, cb, id) {
	var worker = new Worker('./static/xlsxworker.js');
	worker.onmessage = function(e) {
		switch(e.data.t) {
			case 'ready': break;
			case 'e': console.error(e.data.d); importFailed(); break;
			case 'xlsx': cb(JSON.parse(e.data.d), id); break;
		}
	};
	var arr = rABS ? data : btoa(fixdata(data));
	worker.postMessage({d:arr,b:rABS});
}

/* xlsx2socialcalc.js (C) 2014 SheetJS -- http://sheetjs.com */
/* License: Apache 2.0 */
/* vim: set ts=2: */
var sheet_to_socialcalc = (function() {
        var header = [
                "socialcalc:version:1.5",
                "MIME-Version: 1.0",
                "Content-Type: multipart/mixed; boundary=SocialCalcSpreadsheetControlSave"
        ].join("\n");

        var sep = [
                "--SocialCalcSpreadsheetControlSave",
                "Content-type: text/plain; charset=UTF-8",
                ""
        ].join("\n");

        /* TODO: the other parts */
        var meta = [
                "# SocialCalc Spreadsheet Control Save",
                "part:sheet"
        ].join("\n");

        var end = "--SocialCalcSpreadsheetControlSave--";

        var scencode = function(s) { return s.replace(/\\/g, "\\b").replace(/:/g, "\\c").replace(/\n/g,"\\n"); }

        // A sheet name in a stored formula is a room name, and anyone may write
        // the public room of that name, so no name is stored as the file has it.
        // `refs` maps each sheet title of the workbook to what replaces `title!`
        // (Sheet1!A1, 'My Sheet'!A1). Returns null when any other `!` is left:
        // a link to another file ('[1]Prices'!B2), a sheet that is gone, a `!`
        // in a string. SocialCalc closes a string at either kind of quote, so
        // what is one to the file's author need not be one to it. Null as well
        // unless every reference stands by itself, with an operator or nothing
        // on either side (SocialCalc gives `!` the last two operands, so in
        // Sheet1!"b" C1 it reads sheet b), and lies outside whatever SocialCalc
        // takes for a string or for a `#` value, which goes on to the next `!`.
        // `loneref` also bounds the length of the cell address: a longer row
        // number is printed with an exponent once SocialCalc rewrites the
        // formula, and no longer reads as one cell. The caller then keeps the
        // cell's value.
        var sheetref = /"[^"]*"|'((?:[^']|'')*)'(!?)|([\w.\[\]\u0080-\uffff]+)(!?)/g;
        var loneref = /(?:^|[&(*+,\-\/:<=>^]) *('[^'"!]*'!) *[a-z_$][\w$]{0,15} *(?=$|[%&)*+,\-\/:<=>^])|["'][^"']*["']|#(?:N\/A|NAME\?|[^!]*)/gi;
        var rewriterefs = function(f, refs, used) {
                if (!refs) return f;
                var written = 0;
                var out = f.replace(sheetref, function(match, quoted, quotedref, bare, bareref) {
                        var name = quotedref ? quoted.replace(/''/g, "'") : bareref ? bare : null;
                        if(name === null || !Object.prototype.hasOwnProperty.call(refs, name)) return match;
                        if(refs[name]) written++;
                        if(used) used[name] = true;
                        return refs[name];
                });
                var alone = 0;
                out.replace(loneref, function(match, ref) { if(ref) alone++; });
                return out.split('!').length - 1 === written && alone === written ? out : null;
        };

        var scsave = function scsave(ws, refs, used) {
                if(!ws || !ws['!ref']) return "";
                var o = [], oo = [], cell, coord, formula;
                var r = XLSX.utils.decode_range(ws['!ref']);
                for(var R = r.s.r; R <= r.e.r; ++R) {
                        for(var C = r.s.c; C <= r.e.c; ++C) {
                                coord = XLSX.utils.encode_cell({r:R,c:C});
                                if(!(cell = ws[coord]) || cell.v == null) continue;
                                oo = ["cell", coord, 't'];
                                switch(cell.t) {
                                        case 's': case 'str': oo.push(scencode(cell.v)); break;
                                        case 'n':
                                                // SheetJS keeps the text of a date it cannot parse (SpreadsheetML
                                                // DateTime) under the type of a number. Only a real number may go
                                                // into the line-based save unescaped; anything else is text.
                                                if(typeof cell.v !== 'number') { oo.push(scencode(String(cell.v))); break; }
                                                formula = cell.f ? rewriterefs(cell.f, refs, used) : null;
                                                if(formula) {
                                                        oo[2] = 'vtf';
                                                        oo.push('n');
                                                        oo.push(cell.v);
                                                        oo.push(scencode(formula));
                                                }
                                                else {
                                                        oo[2] = 'v';
                                                        oo.push(cell.v);
                                                } break;
                                }
                                o.push(oo.join(":"));
                        }
                }
                o.push("sheet:c:" + (r.e.c - r.s.c + 1) + ":r:" + (r.e.r - r.s.r + 1) + ":tvf:1");
                o.push("valueformat:1:text-wiki");
                o.push("copiedfrom:" + ws['!ref']);
                return o.join("\n");
        };

        return function socialcalcify(ws, refs, used) {
                return [header, sep, meta, sep, scsave(ws, refs, used), end].join("\n");
        };
})();

var dropStatus = document.getElementById('ec-drop-status');
var dropRegion = document.getElementById('drop');
var DROP_IDLE_TEXT = dropStatus.textContent;

function setBusy(busy) {
	dropRegion.classList.toggle('ec-drop--busy', busy);
	if (busy) dropRegion.setAttribute('aria-busy', 'true');
	else dropRegion.removeAttribute('aria-busy');
	dropStatus.textContent = busy ? 'Working\u2026' : DROP_IDLE_TEXT;
}

function importFailed() {
	dropRegion.classList.remove('ec-drop--busy');
	dropRegion.removeAttribute('aria-busy');
	dropRegion.classList.add('ec-drop--error');
	dropStatus.textContent = 'Import failed \u2014 check the file and try again.';
}

// anonymousWhenFramed from packages/shared/src/framing.ts, redone for a classic script.
function anonymousWhenFramed(url) {
	try {
		for (var w = window; w.parent !== w; w = w.parent) void w.parent.location.href;
		return url;
	} catch (e) {
		url = url.replace(/#.*/, '');
		return url + (url.indexOf('?') < 0 ? '?' : '&') + 'anonymous=1';
	}
}

function putSheet(id, contentType, body, retries) {
	return fetch(anonymousWhenFramed('./_/' + id), {
		method: 'PUT',
		headers: { 'content-type': contentType },
		body: body
	}).then(function (res) {
		// Each PUT spends a token of ETHERCALC_ROOM_CREATE_LIMIT; a 429 from
		// it names the seconds until the next one, so wait and ask again.
		var wait = res.status === 429 && Number(res.headers.get('retry-after'));
		retries = retries || 0;
		if (wait > 0 && retries < 3) {
			dropStatus.textContent = 'Working\u2026 the server asks to wait ' + wait + ' s.';
			return new Promise(function (resolve) { setTimeout(resolve, wait * 1000); }).then(function () {
				dropStatus.textContent = 'Working\u2026';
				return putSheet(id, contentType, body, retries + 1);
			});
		}
		if (!res.ok) throw new Error('PUT ' + id + ' \u2192 ' + res.status);
		return res;
	});
}

function process_wb(wb, id) {
	var output = "";
	// Sheet title -> what replaces `title!` in the formulas of this workbook.
	var refs = Object.create(null);
	if (wb.SheetNames.length > 1) {
		var toc = '"#url","#title"\n';
		var names = wb.SheetNames;
		// Each sheet becomes the room id.N. A room name holding a quote or
		// `!` cannot be written as a reference.
		if (!/['"!]/.test(id)) {
			for (var i = 0; i < names.length; i++) refs[names[i]] = "'" + id + '.' + (i+1) + "'!";
		}
		var sheets = names.map(function (k, i) {
			var room = id + '.' + (i+1), used = Object.create(null);
			output = sheet_to_socialcalc(wb.Sheets[k], refs, used);
			toc += '"/' + room + '",';
			toc += '"' + k.replace(/"/g, '""') + '"\n';
			return { title: k, room: room, ref: "'" + room + "'!", save: output, used: Object.keys(used) };
		});
		// A stored reference reads whatever its room holds, and the import ends
		// at the first refused PUT with every room it did not reach left as it
		// was. So a save may name only the rooms in `sent`: a sheet goes after
		// the sheets it refers to. Sheets that refer to each other cannot all
		// wait, so one goes first with the values of the references it may not
		// write yet, and goes `again` with them once every sheet is stored.
		var sent = Object.create(null), again = [];
		var missing = function (sheet) {
			return sheet.used.filter(function (k) { return !sent[k] && refs[k] !== sheet.ref; });
		};
		// Index of the first sheet that waits for nothing; if every one waits,
		// of the sheet that most of the others wait for.
		var next = function () {
			var waiting = Object.create(null), best = 0;
			for (var i = 0; i < sheets.length; i++) {
				var titles = missing(sheets[i]);
				if (!titles.length) return i;
				titles.forEach(function (k) { waiting[refs[k]] = (waiting[refs[k]] || 0) + 1; });
			}
			sheets.forEach(function (sheet, i) {
				if (waiting[sheet.ref] > (waiting[sheets[best].ref] || 0)) best = i;
			});
			return best;
		};
		var step = function(){
			var sheet = sheets.length ? sheets.splice(next(), 1)[0] : again.shift();
			if (sheet) {
				// Formulas name the last room of a repeated title, so only that
				// room makes the title available.
				if (refs[sheet.title] === sheet.ref) sent[sheet.title] = sheet.ref;
				output = missing(sheet).length ? sheet_to_socialcalc(wb.Sheets[sheet.title], sent) : sheet.save;
				if (output !== sheet.save) again.push(sheet);
				putSheet(sheet.room, 'text/x-socialcalc; charset=utf-8', output).then(step, importFailed);
			}
			else {
				putSheet(id, 'text/csv; charset=utf-8', toc).then(function () {
					location.href = './=' + id;
				}, importFailed);
			}
		};
		step();
		return;
	}
	// A lone sheet that names itself means its own cells.
	refs[wb.SheetNames[0]] = '';
	output = sheet_to_socialcalc(wb.Sheets[wb.SheetNames[0]], refs);
	putSheet(id, 'text/x-socialcalc; charset=utf-8', output).then(function () {
		location.href = './' + id;
	}, importFailed);
}

function post_csv (csv, id) {
	putSheet(id, 'text/csv', csv).then(function () {
		location.href = './' + id;
	}, importFailed);
}

var BASE64URICHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_'.split('');
function newId (len, radix) {
    var chars = BASE64URICHARS, newId = [], i=0;
    radix = radix || chars.length;
    len = len || 22;

    // A public room is guarded by its name alone and Math.random can be
    // predicted; getRandomValues (not randomUUID) also works over plain HTTP.
    var random = crypto.getRandomValues(new Uint32Array(len));
    for (i = 0; i < len; i++) newId[i] = chars[random[i] % radix];

    return newId.join('');
};

function get_id(file, checked) {
	if (checked) {
		var id = prompt("Enter a spreadsheet name for " + file + " (alphanumeric only)", "");
		// Cancel returns null; an empty or whitespace-only name would PUT
		// to ./_/ (no id). Both fall back to a random name.
		if (id !== null) {
			id = id.trim().toLowerCase().replace(/\s/g, "_");
			if (id) {
				// Named import can wipe an existing room: PUT /_/:room is a
				// destructive replace (API.md). Confirm before any putSheet.
				// Do not probe GET /_exists/:room — it is gated by
				// shouldDisableRoomIndex and 403s on default self-host.
				// Cancel aborts this file only (no silent random id).
				if (!confirm('A spreadsheet named "' + id + '" will be completely replaced if it already exists. Continue?')) {
					return null;
				}
				return id;
			}
		}
	}
	return newId(10, 36).toLowerCase();
}

var renameSheetCheckbox = document.getElementById('rename_sheet');

function importFiles(files) {
	if (!files || !files.length) return;
	dropRegion.classList.remove('ec-drop--error');
	setBusy(true);
	var started = 0;
	for (let i = 0; i != files.length; ++i) {
		const f = files[i];
		const reader = new FileReader();
		const name = f.name;
		const id = get_id(name, renameSheetCheckbox.checked);
		// null = user cancelled the named-import overwrite confirm.
		if (id === null) continue;
		started++;
		reader.onload = function(e) {
			// rABS path yields a binary string; the fallback yields an
			// ArrayBuffer. ZIP workbooks go directly to SheetJS: decoding a
			// large XLSX/ODS on the main thread just to identify it would add
			// a size-proportional allocation and block. CSV candidates alone
			// are UTF-8 decoded; the workbook path keeps the raw payload.
			var raw = e.target.result;
			if (isCsvCandidate(f, raw)) {
				return post_csv(utf8TextFromPayload(raw), id);
			}
			if(typeof Worker !== 'undefined') {
				xlsxworker(raw, process_wb, id);
			} else {
				var wb;
				if(rABS) {
					wb = XLSX.read(raw, {type: 'binary'});
				} else {
					wb = XLSX.read(btoa(fixdata(raw)), {type: 'base64'});
				}
				process_wb(wb, id);
			}
		};
		reader.onerror = importFailed;
		if(rABS) {
			reader.readAsBinaryString(f);
		} else {
			reader.readAsArrayBuffer(f);
		}
	}
	if (!started) setBusy(false);
}

function handleDrop(e) {
	e.stopPropagation();
	e.preventDefault();
	dropRegion.classList.remove('ec-drop--over');
	importFiles(e.dataTransfer.files);
}

function handleDragover(e) {
	e.stopPropagation();
	e.preventDefault();
	e.dataTransfer.dropEffect = 'copy';
	dropRegion.classList.add('ec-drop--over');
}

if(dropRegion.addEventListener) {
	dropRegion.addEventListener('dragenter', handleDragover, false);
	dropRegion.addEventListener('dragover', handleDragover, false);
	dropRegion.addEventListener('dragleave', function () {
		dropRegion.classList.remove('ec-drop--over');
	}, false);
	dropRegion.addEventListener('drop', handleDrop, false);
}

document.getElementById('ec-file-input').addEventListener('change', function () {
	importFiles(this.files);
	this.value = '';
});
