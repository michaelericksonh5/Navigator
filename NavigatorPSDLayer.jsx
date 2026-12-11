// Navigator: one layer of a PSD for Nano Banana 3 (2.29.16). Never saves over the original.
//   list    <psd>                                  -> "OK\n<id>\t<name path>\n..." (pixel layers only)
//   export  <psd> <layerId> <layer.png> <flat.png> -> the layer alone on the canvas (transparent) + the flat artwork
//   replace <psd> <layerId> <new.png> <out.psd>    -> the layer's pixels replaced by new.png, saved as out.psd
#target photoshop
app.displayDialogs = DialogModes.NO;
var MODE = $.global.NAV_ARG, PSD = $.global.NAV_ARG2, A3 = $.global.NAV_ARG3, A4 = $.global.NAV_ARG4, A5 = $.global.NAV_ARG5;

function walk(parent, path, out) {
    for (var i = 0; i < parent.layers.length; i++) {
        var l = parent.layers[i], name = (path ? path + " / " : "") + l.name;
        if (l.typename == "LayerSet") walk(l, name, out);
        else if (l.kind == LayerKind.NORMAL) out.push({ layer: l, id: l.id, name: name });
    }
    return out;
}
function byId(doc, id) {
    var all = walk(doc, "", []);
    for (var i = 0; i < all.length; i++) if (String(all[i].id) == String(id)) return all[i].layer;
    return null;
}
function hideAll(parent) {
    for (var i = 0; i < parent.layers.length; i++) {
        var l = parent.layers[i];
        if (l.typename == "LayerSet") hideAll(l);
        try { l.visible = false; } catch (e) {}
    }
}
function savePNG(doc, path) {
    var o = new PNGSaveOptions(); o.compression = 6;
    doc.saveAs(new File(path), o, true, Extension.LOWERCASE);
}

var result, opened = null, openedSrc = null;
// Photoshop sometimes opens a file and still throws ("The command Get is not currently available"): the open
// document is used when it is there, and whatever this script opened is always closed again.
function openDoc(path) {
    var f = new File(path);
    try { return app.open(f); }
    catch (e) {
        for (var d = 0; d < app.documents.length; d++) {
            try { if (app.documents[d].fullName.fsName == f.fsName) return app.documents[d]; } catch (e2) {}
        }
        throw e;
    }
}
try {
    // Never close (and so throw away) a copy the user has open with unsaved work.
    for (var d = 0; d < app.documents.length; d++) {
        try { if (app.documents[d].fullName.fsName == new File(PSD).fsName) throw new Error("open"); }
        catch (e0) { if (e0.message == "open") throw new Error("Close " + new File(PSD).name + " in Photoshop first."); }
    }
    var doc = openDoc(PSD); opened = doc;
    if (MODE == "list") {
        var all = walk(doc, "", []), lines = [];
        for (var i = 0; i < all.length; i++) lines.push(all[i].id + "\t" + all[i].name);
        doc.close(SaveOptions.DONOTSAVECHANGES); opened = null;
        result = "OK\n" + lines.join("\n");
    } else if (MODE == "export") {
        var target = byId(doc, A3);
        if (!target) throw new Error("That layer isn't in the file any more.");
        // Saved as copies of this document, never through a new one: Photoshop 2027 throws on commands that
        // return a new document (duplicate, documents.add) even when they work. The file is never saved.
        savePNG(doc, A5);                                 // the flat artwork, for context
        hideAll(doc);                                     // then the layer alone, at its place, see-through around it
        for (var t2 = target; t2 && t2 != doc; t2 = t2.parent) t2.visible = true;
        target.opacity = 100;
        savePNG(doc, A4);
        doc.close(SaveOptions.DONOTSAVECHANGES); opened = null;
        result = "OK";
    } else if (MODE == "replace") {
        var t = byId(doc, A3);
        if (!t) throw new Error("That layer isn't in the file any more.");
        var src = openDoc(A4); openedSrc = src;
        if (src.width.as("px") != doc.width.as("px") || src.height.as("px") != doc.height.as("px"))
            src.resizeImage(doc.width, doc.height, doc.resolution, ResampleMethod.BICUBIC);
        // Copied layer-to-layer, not through the clipboard (a paste here reports no new layer); same size, same place.
        app.activeDocument = src;
        if (src.activeLayer.isBackgroundLayer) src.activeLayer.isBackgroundLayer = false;
        src.activeLayer.name = "nav-new";
        try { src.activeLayer.duplicate(doc, ElementPlacement.PLACEATBEGINNING); } catch (ed) {}
        src.close(SaveOptions.DONOTSAVECHANGES); openedSrc = null;
        app.activeDocument = doc;
        var pasted = doc.layers[0];
        if (pasted.name != "nav-new") throw new Error("The new layer couldn't be brought into the file.");
        var wasLocked = t.allLocked; t.allLocked = false; t.pixelsLocked = false; t.transparentPixelsLocked = false;
        doc.activeLayer = t;
        doc.selection.selectAll(); doc.selection.clear(); doc.selection.deselect();
        pasted.move(t, ElementPlacement.PLACEBEFORE);
        try { pasted.merge(); } catch (em) { if (doc.activeLayer == pasted) throw em; }
        doc.activeLayer.allLocked = wasLocked;
        var o = new PhotoshopSaveOptions(); o.layers = true; o.embedColorProfile = true;
        doc.saveAs(new File(A5), o, true, Extension.LOWERCASE);
        doc.close(SaveOptions.DONOTSAVECHANGES); opened = null;
        result = "OK";
    } else result = "ERROR unknown mode " + MODE;
} catch (e) {
    for (var k = app.documents.length - 1; k >= 0; k--) {
        try { if (app.documents[k].name.indexOf("nav-") == 0) app.documents[k].close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {}
    }
    try { if (openedSrc) openedSrc.close(SaveOptions.DONOTSAVECHANGES); } catch (e4) {}
    try { if (opened) opened.close(SaveOptions.DONOTSAVECHANGES); } catch (e3) {}
    result = "ERROR " + e.message;
}
result;
