// A fixture probe that exits 130 on its own, as one that caught a Ctrl-C does.
console.log("caught a fixture Ctrl-C");
process.exit(130);
