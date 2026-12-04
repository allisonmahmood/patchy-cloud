#!/usr/bin/env python3
"""Prototype-only agent helper: turn a proposal into a browser review link. No server writes."""
import argparse
import json
from pathlib import Path
from urllib.parse import quote, urlsplit, urlunsplit

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('proposal', type=Path)
parser.add_argument('--context', required=True, type=Path)
args = parser.parse_args()
context = json.loads(args.context.read_text())
proposal = json.loads(args.proposal.read_text())
# Browser independently validates the proposal and its exact base revision on preview/apply.
review = {'company': context['company'], 'viewer': context['viewer'], 'proposal': proposal}
base = urlsplit(context['reviewLink']['baseUrl'])
print(urlunsplit((base.scheme, base.netloc, base.path, '', 'proposal=' + quote(json.dumps(review, separators=(',', ':')), safe=''))))
