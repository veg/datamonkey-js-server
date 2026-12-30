const main_port = 7000;
const number_of_processes = 4;

const apps = Array(number_of_processes)
  .fill()
  .map(function(d,i){
    const port = main_port+i;
    return {
      name: "datamonkey:"+port,
      script: "./server.js",
      watch: false,
      args: ["-p", port],
      // Jobs inherit this environment. Uncomment if the compute nodes have no
      // `node` on PATH (AxoMEME runs as a Node CLI there); the path must be
      // visible from the compute nodes.
      // env: { AXOMEME_NODE_BIN: "/shared/path/to/node" },
    }
  });

module.exports = {
  apps: apps
}
