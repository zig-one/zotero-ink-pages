# License and asset notices

The MIT license in `LICENSE` covers the original Ink Pages implementation, documentation, project icon, and original demonstration content.

## Host software

The XPI contains Ink Pages code and assets. At runtime it calls APIs supplied by the user's installation of Zotero and its Mozilla platform. Each upstream project distributes its own code under its own terms.

| Runtime component | How Ink Pages uses it | Upstream |
| --- | --- | --- |
| Zotero | PDF reader integration, library metadata and the plugin lifecycle | [Zotero licensing](https://www.zotero.org/support/licensing) |
| PDF.js as supplied by Zotero | Page geometry and rendering the open PDF to images for paired clients | [PDF.js license](https://github.com/mozilla/pdf.js/blob/master/LICENSE) |
| Mozilla platform and DevTools | HTTP listener, file I/O, subprocesses and offline QR generation | [Mozilla source and licensing](https://www.mozilla.org/en-US/about/governance/policies/license-policy/) |
| Linux iproute2 | Local network-interface discovery via the installed `ip` command | [iproute2 source](https://git.kernel.org/pub/scm/network/iproute2/iproute2.git/) |

Zotero is a registered trademark of the Corporation for Digital Scholarship. Ink Pages is an independent plugin. Product names and visible host interface elements in screenshots belong to their respective owners. [Zotero trademark policy](https://www.zotero.org/support/terms/trademark)

## Documentation images

The demo shows an original reading guide about *Attention Is All You Need* (Vaswani et al., 2017). The guide's diagrams, examples, and handwritten marks were created for this project. The paper's own text, figures, tables and PDF are distributed by the authors and publisher under their terms. [Original paper](https://arxiv.org/abs/1706.03762)
