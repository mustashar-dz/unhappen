#!/usr/bin/env node
import { main } from '../skills/unhappen/scripts/unhappen.mjs'
try { main(process.argv.slice(2)) } catch (e) { console.error('unhappen: ' + e.message); process.exitCode = 2 }
