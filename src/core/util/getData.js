const fs = require("fs");
const path = require("path");
var stripBom = require("strip-bom");
var log = require("./log.js");

const ROOT = path.join(__dirname, "..", "..", "..");

function getdt(){
    var check = true;
    try {
		var t = fs.readFileSync(path.join(ROOT, "data", "data.json"), {encoding: "utf8"})
    } catch (err) {check=false}
    if (check == false){
		ensureExists(path.join(ROOT, "data"));
        log.warn("Data", "Data file not found. Creating a default one...");
        try {
            var df = {};
			fs.writeFileSync(path.join(ROOT, "data", "data.json"), JSON.stringify(df, null, 4), {mode: 0o666});
			global.data = JSON.parse(stripBom(fs.readFileSync(path.join(ROOT, "data", "data.json"), {encoding: "utf8"})));
        }
        catch (err) {
            log.err("Data", `Cannot write data, returned an error: ${err}`, "Existing...");
            process.exit(102);
        }
    }
    else{
		global.data = JSON.parse(stripBom(fs.readFileSync(path.join(ROOT, "data", "data.json"), {encoding: "utf8"})));
    }
    mergeSuffixedUserData();
}

function canonicalUserId(id) {
    return String(id).split("@")[0].split(":")[0];
}

function mergeUserRecords(bare, extra) {
    for (var k in extra) {
        if (!(k in bare)) { bare[k] = extra[k]; continue; }
        var a = bare[k], b = extra[k];
        if (typeof a === "number" && typeof b === "number") {
            // Absolute epoch timestamps must keep the latest value, never a sum:
            // adding two "last action" times lands decades in the future and breaks cooldowns.
            var isTimestamp = (a > 1e11 && b > 1e11) || k === "countdown";
            bare[k] = isTimestamp ? Math.max(a, b) : a + b;
        } else if (Array.isArray(a) && Array.isArray(b)) {
            for (var i = 0; i < b.length; i++) if (a.indexOf(b[i]) === -1) a.push(b[i]);
        } else if (a && b && typeof a === "object" && typeof b === "object") {
            mergeUserRecords(a, b);
        }
    }
    return bare;
}

function mergeSuffixedUserData() {
    if (!global.data) return;
    var containers = [global.data.economy, global.data.xpc, global.data.rankcard, (global.data.hunt || {}).players];
    var merged = 0;
    containers.forEach(function (c) {
        if (!c || typeof c !== "object") return;
        Object.keys(c).forEach(function (key) {
            if (key.indexOf("@") === -1) return;
            var canon = canonicalUserId(key);
            if (canon === key || !canon) return;
            if (c[canon]) mergeUserRecords(c[canon], c[key]);
            else c[canon] = c[key];
            delete c[key];
            merged++;
        });
    });
    if (merged > 0) log.log("Data", "Merged " + merged + " split E2EE user record(s) into the canonical non-E2EE records.");
}

function getprdt(){
    var check = true;
    try {
		var t = fs.readFileSync(path.join(ROOT, "data", "prdata.json"), {encoding: "utf8"})
    } catch (err) {check=false}
    if (check == false){
        try {
			ensureExists(path.join(ROOT, "data"));
            var df = {};
			fs.writeFileSync(path.join(ROOT, "data", "prdata.json"), JSON.stringify(df, null, 4), {mode: 0o666});
			global.prdata = JSON.parse(stripBom(fs.readFileSync(path.join(ROOT, "data", "prdata.json"), {encoding: "utf8"})));
        }
        catch (err) {
            log.err("Data", `Cannot write data, returned an error: ${err}`, "Existing...");
            process.exit(102);
        }
    }
    else{
		global.prdata = JSON.parse(stripBom(fs.readFileSync(path.join(ROOT, "data", "prdata.json"), {encoding: "utf8"})));
    }
}

function getUser(){
    if(!fs.existsSync(path.join(ROOT, "data", "user.json"))){
		try {
            ensureExists(path.join(ROOT, "data"));
            
            fs.writeFileSync(path.join(ROOT, "data", "user.json"), JSON.stringify({}, null, 4), {mode: 0o666});
            global.userInfo = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "user.json"), {encoding: "utf8"}));
        }
        catch (err) {
            log.err("Data", `Cannot write data, returned an error: ${err}`, "Existing...");
            process.exit(102);
        }
    } else global.userInfo = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "user.json"), {encoding: "utf8"}));
}

function ensureExists(path, mask) {
  if (typeof mask != 'number') {
    mask = 0o777;
  }
  try {
    fs.mkdirSync(path, {
      mode: mask,
      recursive: true
    });
    return;
  } catch (ex) {
    return {
      err: ex
    };
  }
}
module.exports = {
    getdt,
    getprdt,
    getUser
}