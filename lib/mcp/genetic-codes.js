/**
 * Genetic-code lookup for MCP pre-flight validation.
 *
 * Identity comes from app/code.js, the table every job descriptor resolves through
 * (genetic_code = code[gencodeid + 1], so a gencodeid is the 0-based row and 0 is Universal).
 * The stop-codon sets are HyPhy's own GeneticCodeExclusions for the same rows, read from
 * res/TemplateBatchFiles/TemplateModels/chooseGeneticCode.def, so this check rejects exactly the
 * codons HyPhy removes from the codon filter under that code. The sets are kept here because the
 * server has no other copy: app/code.js is names only.
 */

const code = require("../../app/code").code;

// Keyed by the names in app/code.js.
const STOP_CODONS_BY_NAME = {
  "Universal": ["TAA", "TAG", "TGA"],
  "Vertebrate-mtDNA": ["AGA", "AGG", "TAA", "TAG"],
  "Yeast-mtDNA": ["TAA", "TAG"],
  "Mold-Protozoan-mtDNA": ["TAA", "TAG"],
  "Invertebrate-mtDNA": ["TAA", "TAG"],
  "Ciliate-Nuclear": ["TGA"],
  "Echinoderm-mtDNA": ["TAA", "TAG"],
  "Euplotid-Nuclear": ["TAA", "TAG"],
  "Alt-Yeast-Nuclear": ["TAA", "TAG", "TGA"],
  "Ascidian-mtDNA": ["TAA", "TAG"],
  "Flatworm-mtDNA": ["TAG"],
  "Blepharisma-Nuclear": ["TAA", "TGA"],
  "Chlorophycean-mtDNA": ["TAA", "TGA"],
  "Trematode-mtDNA": ["TAA", "TAG"],
  "Scenedesmus-obliquus-mtDNA": ["TAA", "TCA", "TGA"],
  "Thraustochytrium-mtDNA": ["TAA", "TAG", "TGA", "TTA"],
  "Pterobranchia-mtDNA": ["TAA", "TAG"],
  "SR1-and-Gracilibacteria": ["TAA", "TAG"],
  "Pachysolen-Nuclear": ["TAA", "TAG", "TGA"]
};

function canonicalName(name) {
  // Accept the spaced spellings older clients send ("Vertebrate mtDNA").
  const wanted = String(name).trim().replace(/\s+/g, "-").toLowerCase();
  const keys = Object.keys(STOP_CODONS_BY_NAME);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === wanted) return keys[i];
  }
  return null;
}

/**
 * Resolve the genetic code a job will run under from MCP params.
 *
 * `gencodeid` (0-based) wins over `genetic_code` (name) when both are present, matching
 * spawn-helpers, which hands the id to the job descriptor. Neither present means Universal.
 *
 * @returns {{id: number, name: string, stops: string[]}|{error: string}}
 */
function resolveGeneticCode(params) {
  const p = params || {};
  if (p.gencodeid != null && p.gencodeid !== "") {
    const id = Number(p.gencodeid);
    const name = Number.isInteger(id) ? code[String(id + 1)] : undefined;
    if (!name || !STOP_CODONS_BY_NAME[name]) {
      return { error: "Unknown gencodeid " + JSON.stringify(p.gencodeid) +
        ". Valid ids are 0-" + (Object.keys(STOP_CODONS_BY_NAME).length - 1) + " (0 is Universal)." };
    }
    return { id: id, name: name, stops: STOP_CODONS_BY_NAME[name] };
  }
  if (p.genetic_code != null && p.genetic_code !== "") {
    const name = canonicalName(p.genetic_code);
    if (!name) {
      return { error: "Unknown genetic_code " + JSON.stringify(p.genetic_code) +
        ". Valid names: " + Object.keys(STOP_CODONS_BY_NAME).join(", ") + "." };
    }
    return { id: Object.keys(STOP_CODONS_BY_NAME).indexOf(name), name: name, stops: STOP_CODONS_BY_NAME[name] };
  }
  return { id: 0, name: "Universal", stops: STOP_CODONS_BY_NAME.Universal };
}

exports.resolveGeneticCode = resolveGeneticCode;
exports.STOP_CODONS_BY_NAME = STOP_CODONS_BY_NAME;
