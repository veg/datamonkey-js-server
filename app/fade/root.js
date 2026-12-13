// Rooted-tree helpers for FADE. FADE's substitution model is directional, so
// FADE.bf refuses an unrooted tree; it can root one itself when given
// --root NODE_NAME (veg/hyphy#2050). These checks run before submission so a
// missing or unusable root is reported to the user instead of failing in the
// queue.

// Characters allowed in a root node name. The name travels inside sbatch
// --export / qsub -v (comma-separated) and a shell variable, so anything that
// could split or quote those is rejected. HyPhy-cleaned names fit this set.
var ROOT_NODE_PATTERN = /^[A-Za-z0-9_.|-]+$/;

// Remove [comments] (FigTree/NHX annotations) and {branch tags}, which can
// contain commas or parentheses that are not tree structure.
function stripAnnotations(tree) {
  return tree.replace(/\[[^\]]*\]/g, "").replace(/\{[^}]*\}/g, "");
}

// A Newick tree is rooted when its outermost clade has exactly two children,
// which is how HyPhy decides it. Returns false for an empty or malformed tree.
function isRootedNewick(tree) {
  if (!tree || typeof tree !== "string") return false;
  var t = stripAnnotations(tree).trim();
  var start = t.indexOf("(");
  if (start < 0) return false;
  var depth = 0,
    children = 1;
  for (var i = start; i < t.length; i++) {
    var c = t[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return children === 2;
    } else if (c === "," && depth === 1) children++;
  }
  return false;
}

// True when `name` labels a node (leaf or named internal node) of `tree`.
function treeHasNode(tree, name) {
  if (!tree || !name) return false;
  var escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  var re = new RegExp("[(),]" + escaped + "(?=[:,);\\[{\\s]|$)");
  return re.test(stripAnnotations(tree).replace(/\s+/g, ""));
}

// Decide what to pass to FADE.bf. Returns { root: "<name>" | "" } when the job
// can run, or { error: "<message for the user>" } when it must be rejected.
// A tree that is already rooted ignores root_node; FADE never auto-roots.
function resolveRoot(tree, rootNode) {
  if (isRootedNewick(tree)) return { root: "" };

  var name = typeof rootNode === "string" ? rootNode.trim() : "";
  if (!name) {
    return {
      error:
        "FADE requires a rooted tree. Choose an outgroup leaf on the FADE form, or upload a tree whose root has exactly two children."
    };
  }
  if (!ROOT_NODE_PATTERN.test(name)) {
    return {
      error:
        "FADE root node '" + name + "' contains characters that are not allowed. Use a sequence name made of letters, digits, '_', '.', '-' or '|'."
    };
  }
  if (!treeHasNode(tree, name)) {
    return {
      error:
        "FADE root node '" + name + "' does not appear in the submitted tree. Choose one of the tree's sequence names and resubmit."
    };
  }
  return { root: name };
}

exports.isRootedNewick = isRootedNewick;
exports.treeHasNode = treeHasNode;
exports.resolveRoot = resolveRoot;
