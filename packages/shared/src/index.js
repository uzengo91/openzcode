"use strict";

const workspace = require("./workspace");
const framing = require("./framing");
const protocol = require("./protocol");
const projection = require("./projection");
const platform = require("./platform");

module.exports = {
  ...workspace,
  ...framing,
  ...protocol,
  ...projection,
  ...platform,
};
