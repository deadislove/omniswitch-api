'use strict';

const fs = require('fs');
const path = require('path');

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '.merchant-admin-fixture.json'), 'utf8'));

function addAuthHeader(requestParams, context, ee, next) {
  requestParams.headers = {
    ...requestParams.headers,
    Authorization: `Bearer ${fixture.adminToken}`,
  };
  return next();
}

// A plain flow-level `function:` step uses the (context, events, done)
// signature — different from `beforeRequest`'s (requestParams, context,
// ee, next). Using the wrong one here silently threw on every virtual
// user in this scenario the first time around.
function setProbeMerchantId(context, events, done) {
  context.vars.probeMerchantId = fixture.probeMerchantId;
  return done();
}

module.exports = { addAuthHeader, setProbeMerchantId };
