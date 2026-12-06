/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/sharepot_vault.json`.
 */
export type SharepotVault = {
  "address": "6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd",
  "metadata": {
    "name": "sharepotVault",
    "version": "0.1.0",
    "spec": "0.1.0"
  },
  "instructions": [
    {
      "name": "claim",
      "docs": [
        "Books priced requests and pays everything the member is owed, only to a USDC account of the member. Anyone",
        "may trigger it. Refused (nothing paid) while the vault's USDC, net of pending deposits, does not cover it."
      ],
      "discriminator": [
        62,
        198,
        214,
        193,
        213,
        159,
        108,
        210
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "member",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  101,
                  109,
                  98,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              },
              {
                "kind": "account",
                "path": "member.owner",
                "account": "member"
              }
            ]
          }
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "usdcMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "usdcAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "ownerUsdc",
          "docs": [
            "Always a USDC account of the member: anyone may trigger a claim, the money only goes to its owner."
          ],
          "writable": true
        },
        {
          "name": "usdcTokenProgram"
        }
      ],
      "args": []
    },
    {
      "name": "closeDay",
      "docs": [
        "Anyone: prices every open vault day ≤ the latest settled perp day at its close.",
        "remaining_accounts: the VaultDay of every open day ≤ settled_day.day (writable), none missing."
      ],
      "discriminator": [
        156,
        214,
        132,
        15,
        27,
        77,
        42,
        79
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "perpPool",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "settledDay",
          "docs": [
            "The latest settled perp day."
          ]
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "position"
        },
        {
          "name": "usdcAccount",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockAccount",
          "relations": [
            "vault"
          ]
        }
      ],
      "args": []
    },
    {
      "name": "configure",
      "discriminator": [
        245,
        7,
        108,
        117,
        95,
        196,
        54,
        217
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "signer",
          "signer": true
        }
      ],
      "args": [
        {
          "name": "change",
          "type": {
            "defined": {
              "name": "vaultConfig"
            }
          }
        }
      ]
    },
    {
      "name": "deposit",
      "docs": [
        "Deposits USDC (and, stock vault only, stock) for pricing at the close of the current member window's day.",
        "remaining_accounts: priced VaultDays of the member's pending requests (they get booked first)."
      ],
      "discriminator": [
        242,
        35,
        198,
        137,
        82,
        225,
        242,
        182
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "perpPool",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "day",
          "docs": [
            "The perp day of the current member window (checked by the engine)."
          ]
        },
        {
          "name": "vday",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  100,
                  97,
                  121
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              },
              {
                "kind": "account",
                "path": "day.day",
                "account": "day"
              }
            ]
          }
        },
        {
          "name": "member",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  101,
                  109,
                  98,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              },
              {
                "kind": "account",
                "path": "user"
              }
            ]
          }
        },
        {
          "name": "usdcMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "usdcAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "userUsdc",
          "docs": [
            "Required when depositing USDC."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "userStock",
          "docs": [
            "Required when depositing stock."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "usdcTokenProgram"
        },
        {
          "name": "stockTokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "usdcAmount",
          "type": "u64"
        },
        {
          "name": "stockAmount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "deskSell",
      "docs": [
        "Desk alone, stable vault only: buys `amount_in` of the vault's own (loose) stock for `amount_out` USDC, at no",
        "less than the pool's last close − trade_bound_bps, within the turnover cap (a sale that only raises what the",
        "vault owes is exempt, as in `trade`). The stable vault's loose stock is exposure it should not have: the desk",
        "can take it out even when the keeper does not."
      ],
      "discriminator": [
        246,
        101,
        25,
        58,
        54,
        71,
        112,
        40
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "desk",
          "signer": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "perpPool",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "position",
          "docs": [
            "for the turnover cap."
          ]
        },
        {
          "name": "usdcMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "usdcAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "deskUsdc",
          "writable": true
        },
        {
          "name": "deskStock",
          "writable": true
        },
        {
          "name": "usdcTokenProgram"
        },
        {
          "name": "stockTokenProgram"
        }
      ],
      "args": [
        {
          "name": "amountIn",
          "type": "u64"
        },
        {
          "name": "amountOut",
          "type": "u64"
        }
      ]
    },
    {
      "name": "hedgeBuy",
      "docs": [
        "Keeper and desk, stable vault only: buys `stock_out` stock from the desk for `usdc_in` of the vault's own",
        "USDC (same price bound and turnover cap as `trade`) and, in the same instruction, enters exactly the stock",
        "that arrived into the hedge tier for the current perp day (same preconditions as `perp_enter`). The stable",
        "vault never holds bought stock outside its hedge. Emits `Traded` and `PerpEntered`.",
        "remaining_accounts: passed to the perp (settled days that book the position's filled entries)."
      ],
      "discriminator": [
        124,
        255,
        247,
        155,
        8,
        141,
        42,
        220
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "keeper",
          "signer": true
        },
        {
          "name": "desk",
          "signer": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "authority",
          "docs": [
            "the perp marks its user so)."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "perpPool",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "day",
          "docs": [
            "The current perp day (the entry goes into its close)."
          ],
          "writable": true
        },
        {
          "name": "position",
          "writable": true
        },
        {
          "name": "perpVault",
          "writable": true
        },
        {
          "name": "usdcMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "usdcAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "deskUsdc",
          "writable": true
        },
        {
          "name": "deskStock",
          "writable": true
        },
        {
          "name": "usdcTokenProgram"
        },
        {
          "name": "stockTokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "perpProgram",
          "address": "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X"
        }
      ],
      "args": [
        {
          "name": "usdcIn",
          "type": "u64"
        },
        {
          "name": "stockOut",
          "type": "u64"
        }
      ]
    },
    {
      "name": "initVault",
      "docs": [
        "Perp pool admin: creates the pool's vault of `kind` with its two token accounts (owned by the Authority PDA)."
      ],
      "discriminator": [
        77,
        79,
        85,
        150,
        33,
        217,
        52,
        106
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "perpPool"
        },
        {
          "name": "usdcMint"
        },
        {
          "name": "stockMint"
        },
        {
          "name": "usdcAccount",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  117,
                  115,
                  100,
                  99
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "stockAccount",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  111,
                  99,
                  107
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "admin",
          "writable": true,
          "signer": true
        },
        {
          "name": "usdcTokenProgram"
        },
        {
          "name": "stockTokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "initVaultArgs"
            }
          }
        }
      ]
    },
    {
      "name": "perpCancel",
      "docs": [
        "Admin only (emergencies; the keeper never needs it — each cancel keeps the perp's entry fee, so a keeper",
        "looping enter + cancel could bleed the vault): takes back `amount` (0 = all) of the vault's entry waiting for",
        "the current perp day's close; the refund (minus the perp's kept fee, if any) lands in the vault's stock account."
      ],
      "discriminator": [
        159,
        96,
        176,
        5,
        135,
        37,
        203,
        80
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "admin",
          "docs": [
            "The vault's admin (not the keeper)."
          ],
          "signer": true
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "perpPool",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "position",
          "writable": true
        },
        {
          "name": "perpVault",
          "writable": true
        },
        {
          "name": "stockMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockTokenProgram"
        },
        {
          "name": "perpProgram",
          "address": "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "perpClaim",
      "docs": [
        "Anyone: withdraws the vault's perp exit queued for `day_no` (filled at `settled_day`) into the vault's stock",
        "account. The exit must still be in the position (else sweep + resolve_exit) and exactly its tokens must",
        "arrive. remaining_accounts: passed to the perp (settled days that book filled entries)."
      ],
      "discriminator": [
        136,
        75,
        69,
        189,
        14,
        237,
        187,
        190
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "perpPool",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "position",
          "writable": true
        },
        {
          "name": "settledDay"
        },
        {
          "name": "perpVault",
          "writable": true
        },
        {
          "name": "stockMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockTokenProgram"
        },
        {
          "name": "perpProgram",
          "address": "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X"
        }
      ],
      "args": [
        {
          "name": "dayNo",
          "type": "u64"
        }
      ]
    },
    {
      "name": "perpEnter",
      "docs": [
        "Keeper: enters `amount` of the vault's stock into its perp tier for the current perp day.",
        "remaining_accounts: passed to the perp (settled days that book the position's filled entries)."
      ],
      "discriminator": [
        166,
        10,
        250,
        178,
        39,
        123,
        55,
        69
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "keeper",
          "signer": true
        },
        {
          "name": "authority",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "perpPool",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "position",
          "docs": [
            "The vault's position (created beforehand by the perp's permissionless `credit`, so the Authority never pays)."
          ],
          "writable": true
        },
        {
          "name": "perpVault",
          "writable": true
        },
        {
          "name": "stockMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "usdcAccount",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockTokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "perpProgram",
          "address": "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "perpExit",
      "docs": [
        "Keeper: queues `shares` of the vault's perp position to exit at the current perp day's close. The stable",
        "vault's exit also needs the desk's signature (`desk`), unless the admin signs as the keeper."
      ],
      "discriminator": [
        86,
        167,
        137,
        208,
        78,
        108,
        144,
        239
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "keeper",
          "signer": true
        },
        {
          "name": "desk",
          "docs": [
            "The vault's desk, co-signing: required for the stable vault (unless `keeper` is the admin), else optional."
          ],
          "signer": true,
          "optional": true
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "perpPool",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "position",
          "writable": true
        },
        {
          "name": "perpProgram",
          "address": "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X"
        }
      ],
      "args": [
        {
          "name": "shares",
          "type": "u128"
        }
      ]
    },
    {
      "name": "resolveExit",
      "docs": [
        "Anyone: accounts for the vault's exit of `day_no` that was claimed outside the vault, once its tokens are in",
        "the vault's stock account (claimed straight there, or moved there by `sweep`)."
      ],
      "discriminator": [
        133,
        254,
        110,
        42,
        133,
        45,
        225,
        176
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "position"
        },
        {
          "name": "settledDay",
          "docs": [
            "The settled perp day that filled the exit."
          ]
        },
        {
          "name": "stockAccount",
          "relations": [
            "vault"
          ]
        }
      ],
      "args": [
        {
          "name": "dayNo",
          "type": "u64"
        }
      ]
    },
    {
      "name": "sweep",
      "docs": [
        "Anyone: moves the whole balance of another token account owned by the vault's Authority (USDC or stock) into",
        "the vault's own account of that mint."
      ],
      "discriminator": [
        40,
        23,
        234,
        175,
        14,
        61,
        154,
        177
      ],
      "accounts": [
        {
          "name": "vault"
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "from",
          "docs": [
            "Any other token account of `mint` owned by the Authority."
          ],
          "writable": true
        },
        {
          "name": "to",
          "docs": [
            "The vault's own account of `mint`."
          ],
          "writable": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": []
    },
    {
      "name": "syncMember",
      "docs": [
        "Books the member's priced requests (anyone; for clients). With nothing to book it changes nothing and emits",
        "nothing."
      ],
      "discriminator": [
        63,
        147,
        210,
        27,
        36,
        208,
        197,
        156
      ],
      "accounts": [
        {
          "name": "vault"
        },
        {
          "name": "member",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  101,
                  109,
                  98,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              },
              {
                "kind": "account",
                "path": "member.owner",
                "account": "member"
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "topUp",
      "docs": [
        "Admin: tops the vault's USDC up from the admin's account (booked as the vault's own; the way out of",
        "`Insolvent`). USDC sent to the vault's account any other way is never counted."
      ],
      "discriminator": [
        236,
        225,
        96,
        9,
        60,
        106,
        77,
        208
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "admin",
          "signer": true
        },
        {
          "name": "usdcMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "usdcAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "adminUsdc",
          "writable": true
        },
        {
          "name": "usdcTokenProgram"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "trade",
      "docs": [
        "Keeper and desk: swaps the vault's USDC for the desk's stock (`buy_stock`, stock vault only) or back, at a",
        "price within trade_bound_bps of the pool's last close, measured on what actually arrived. A buy spends only",
        "the vault's own USDC (not owed, not pending deposits); a sell only stock its books explain; every trade",
        "counts against the perp day's turnover cap."
      ],
      "discriminator": [
        178,
        144,
        26,
        216,
        241,
        187,
        206,
        130
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "keeper",
          "signer": true
        },
        {
          "name": "desk",
          "signer": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "perpPool",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "authority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "position",
          "docs": [
            "for the turnover cap."
          ]
        },
        {
          "name": "usdcMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockMint",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "usdcAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "stockAccount",
          "writable": true,
          "relations": [
            "vault"
          ]
        },
        {
          "name": "deskUsdc",
          "writable": true
        },
        {
          "name": "deskStock",
          "writable": true
        },
        {
          "name": "usdcTokenProgram"
        },
        {
          "name": "stockTokenProgram"
        }
      ],
      "args": [
        {
          "name": "buyStock",
          "type": "bool"
        },
        {
          "name": "amountIn",
          "type": "u64"
        },
        {
          "name": "amountOut",
          "type": "u64"
        }
      ]
    },
    {
      "name": "withdraw",
      "docs": [
        "Queues `shares` for pricing at the close of the current member window's day. Allowed while paused."
      ],
      "discriminator": [
        183,
        18,
        70,
        156,
        148,
        109,
        161,
        34
      ],
      "accounts": [
        {
          "name": "vault",
          "writable": true
        },
        {
          "name": "perpPool",
          "relations": [
            "vault"
          ]
        },
        {
          "name": "day"
        },
        {
          "name": "vday",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  100,
                  97,
                  121
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              },
              {
                "kind": "account",
                "path": "day.day",
                "account": "day"
              }
            ]
          }
        },
        {
          "name": "member",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  101,
                  109,
                  98,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              },
              {
                "kind": "account",
                "path": "user"
              }
            ]
          }
        },
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "shares",
          "type": "u128"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "member",
      "discriminator": [
        54,
        19,
        162,
        21,
        29,
        166,
        17,
        198
      ]
    },
    {
      "name": "vault",
      "discriminator": [
        211,
        8,
        232,
        43,
        2,
        152,
        117,
        119
      ]
    },
    {
      "name": "vaultDay",
      "discriminator": [
        87,
        227,
        47,
        41,
        78,
        213,
        204,
        121
      ]
    }
  ],
  "events": [
    {
      "name": "claimed",
      "discriminator": [
        217,
        192,
        123,
        72,
        108,
        150,
        248,
        33
      ]
    },
    {
      "name": "dayClosed",
      "discriminator": [
        152,
        8,
        69,
        146,
        232,
        175,
        151,
        96
      ]
    },
    {
      "name": "dayPriced",
      "discriminator": [
        253,
        175,
        155,
        203,
        186,
        62,
        148,
        214
      ]
    },
    {
      "name": "deposited",
      "discriminator": [
        111,
        141,
        26,
        45,
        161,
        35,
        100,
        57
      ]
    },
    {
      "name": "exitResolved",
      "discriminator": [
        118,
        199,
        253,
        57,
        169,
        108,
        235,
        79
      ]
    },
    {
      "name": "memberSynced",
      "discriminator": [
        100,
        27,
        192,
        66,
        158,
        148,
        218,
        88
      ]
    },
    {
      "name": "perpCancelled",
      "discriminator": [
        103,
        53,
        180,
        205,
        144,
        47,
        6,
        167
      ]
    },
    {
      "name": "perpClaimed",
      "discriminator": [
        252,
        18,
        28,
        236,
        123,
        226,
        188,
        253
      ]
    },
    {
      "name": "perpEntered",
      "discriminator": [
        209,
        167,
        8,
        87,
        10,
        209,
        240,
        0
      ]
    },
    {
      "name": "perpExitRequested",
      "discriminator": [
        178,
        157,
        239,
        167,
        47,
        119,
        211,
        97
      ]
    },
    {
      "name": "swept",
      "discriminator": [
        254,
        138,
        9,
        198,
        192,
        61,
        165,
        135
      ]
    },
    {
      "name": "toppedUp",
      "discriminator": [
        97,
        81,
        238,
        182,
        97,
        234,
        177,
        152
      ]
    },
    {
      "name": "traded",
      "discriminator": [
        225,
        202,
        73,
        175,
        147,
        43,
        160,
        150
      ]
    },
    {
      "name": "vaultConfigChanged",
      "discriminator": [
        92,
        114,
        229,
        82,
        31,
        138,
        224,
        140
      ]
    },
    {
      "name": "vaultCreated",
      "discriminator": [
        117,
        25,
        120,
        254,
        75,
        236,
        78,
        115
      ]
    },
    {
      "name": "withdrawRequested",
      "discriminator": [
        114,
        16,
        240,
        206,
        93,
        128,
        151,
        39
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "notAdmin",
      "msg": "only the admin"
    },
    {
      "code": 6001,
      "name": "notKeeper",
      "msg": "only the keeper or the admin"
    },
    {
      "code": 6002,
      "name": "notDesk",
      "msg": "the desk must be the vault's desk and sign"
    },
    {
      "code": 6003,
      "name": "badConfig",
      "msg": "bad configuration"
    },
    {
      "code": 6004,
      "name": "paused",
      "msg": "vault paused: no new deposits (withdrawals still work)"
    },
    {
      "code": 6005,
      "name": "zero",
      "msg": "amount must be > 0"
    },
    {
      "code": 6006,
      "name": "tooSmall",
      "msg": "deposit below $1"
    },
    {
      "code": 6007,
      "name": "capReached",
      "msg": "vault full"
    },
    {
      "code": 6008,
      "name": "stockIntoStable",
      "msg": "the stable vault takes USDC only"
    },
    {
      "code": 6009,
      "name": "noDayScheduled",
      "msg": "the next perp day is not scheduled yet"
    },
    {
      "code": 6010,
      "name": "wrongDay",
      "msg": "wrong perp day for the current member window"
    },
    {
      "code": 6011,
      "name": "pendingOtherDay",
      "msg": "a request for another day is still waiting for its price"
    },
    {
      "code": 6012,
      "name": "tooManyOpenDays",
      "msg": "too many days waiting for a price: close_day first"
    },
    {
      "code": 6013,
      "name": "dayPriced",
      "msg": "this day is already priced"
    },
    {
      "code": 6014,
      "name": "insufficientShares",
      "msg": "not enough shares"
    },
    {
      "code": 6015,
      "name": "nothingToClaim",
      "msg": "nothing to claim"
    },
    {
      "code": 6016,
      "name": "notYetLiquid",
      "msg": "not enough USDC in the vault yet: try after the keeper's next trade"
    },
    {
      "code": 6017,
      "name": "notLatestClose",
      "msg": "needs the latest settled perp day"
    },
    {
      "code": 6018,
      "name": "entryUnbooked",
      "msg": "the vault's filled perp entry must be credited first"
    },
    {
      "code": 6019,
      "name": "exitUnclaimed",
      "msg": "the vault's perp exit must be claimed first (perp_claim)"
    },
    {
      "code": 6020,
      "name": "exitClaimedElsewhere",
      "msg": "a perp exit of the vault was claimed outside the vault: sweep + resolve_exit first"
    },
    {
      "code": 6021,
      "name": "missingVaultDay",
      "msg": "pass the VaultDay of every open day up to the settled day, once, writable"
    },
    {
      "code": 6022,
      "name": "nothingToClose",
      "msg": "no open day up to this close"
    },
    {
      "code": 6023,
      "name": "insolvent",
      "msg": "vault NAV is not positive"
    },
    {
      "code": 6024,
      "name": "earlierDayOpen",
      "msg": "an earlier vault day must be closed first"
    },
    {
      "code": 6025,
      "name": "exposureTooHigh",
      "msg": "stock vault would exceed 1x"
    },
    {
      "code": 6026,
      "name": "priceOutOfBound",
      "msg": "trade price outside the bound around the last close"
    },
    {
      "code": 6027,
      "name": "spendsOwed",
      "msg": "the trade would spend USDC owed to members or their pending deposits"
    },
    {
      "code": 6028,
      "name": "noPrice",
      "msg": "no settled close yet"
    },
    {
      "code": 6029,
      "name": "unknownExit",
      "msg": "the vault has no such perp exit"
    },
    {
      "code": 6030,
      "name": "exitNotClaimed",
      "msg": "that exit is still in the position: use perp_claim"
    },
    {
      "code": 6031,
      "name": "notSettled",
      "msg": "this settled day did not fill that exit"
    },
    {
      "code": 6032,
      "name": "notArrived",
      "msg": "the exit's tokens are not in the vault's stock account yet: sweep them first"
    },
    {
      "code": 6033,
      "name": "wrongAccount",
      "msg": "wrong account"
    },
    {
      "code": 6034,
      "name": "wrongPool",
      "msg": "account belongs to another pool"
    },
    {
      "code": 6035,
      "name": "unsupportedMint",
      "msg": "token not supported: it has an active transfer hook"
    },
    {
      "code": 6036,
      "name": "mathOverflow",
      "msg": "arithmetic overflow"
    },
    {
      "code": 6037,
      "name": "zeroShares",
      "msg": "a day's deposits would get (almost) no shares: refused"
    },
    {
      "code": 6038,
      "name": "notOwnStock",
      "msg": "only the vault's own stock (not pending deposits, not unexplained tokens)"
    },
    {
      "code": 6039,
      "name": "claimMismatch",
      "msg": "the perp claim did not pay the exit's tokens into the vault"
    },
    {
      "code": 6040,
      "name": "wrongKind",
      "msg": "not for this kind of vault (the stable vault buys stock only through hedge_buy)"
    },
    {
      "code": 6041,
      "name": "turnoverCap",
      "msg": "desk trades of this perp day would exceed the turnover cap"
    }
  ],
  "types": [
    {
      "name": "batch",
      "docs": [
        "One per day, tier and bucket (0 = pays fees, 1 = treasury, fee-free)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "depIn",
            "docs": [
              "Gross tokens queued to enter."
            ],
            "type": "u128"
          },
          {
            "name": "sharesOut",
            "docs": [
              "Shares minted for them at the close."
            ],
            "type": "u128"
          },
          {
            "name": "redIn",
            "docs": [
              "Shares that exited at the close."
            ],
            "type": "u128"
          },
          {
            "name": "tokensOut",
            "docs": [
              "Tokens owed for them, after the fee."
            ],
            "type": "u128"
          },
          {
            "name": "gen",
            "docs": [
              "The tier's generation when this batch was filled."
            ],
            "type": "u32"
          }
        ]
      }
    },
    {
      "name": "claimed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "usdc",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "day",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "cutoff",
            "docs": [
              "Requests strictly before this time belong to this day."
            ],
            "type": "i64"
          },
          {
            "name": "prevCutoff",
            "docs": [
              "Cutoff of the previous day (0 for day 1): a request at `now` belongs to the day with prev_cutoff <= now < cutoff."
            ],
            "type": "i64"
          },
          {
            "name": "state",
            "type": "u8"
          },
          {
            "name": "proposedAt",
            "type": "i64"
          },
          {
            "name": "value",
            "docs": [
              "Token value at the close (close x issuer multiplier, any fixed point; only ratios are used)."
            ],
            "type": "u64"
          },
          {
            "name": "evidence",
            "docs": [
              "Hash of the price evidence the value came from."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "rolledTo",
            "docs": [
              "A skipped day's requests were moved here."
            ],
            "type": "u64"
          },
          {
            "name": "coversFrom",
            "docs": [
              "For a settled day: the first day whose requests it filled (itself, or the first of the skipped days before it).",
              "A request of day d was filled by settled day s iff s.covers_from <= d <= s.day."
            ],
            "type": "u64"
          },
          {
            "name": "cancelFee",
            "docs": [
              "Entry fees kept from entries taken back before this close."
            ],
            "type": "u128"
          },
          {
            "name": "batches",
            "type": {
              "array": [
                {
                  "array": [
                    {
                      "defined": {
                        "name": "batch"
                      }
                    },
                    2
                  ]
                },
                5
              ]
            }
          },
          {
            "name": "redQueued",
            "docs": [
              "Shares queued to exit at this close, per tier and bucket, all of generation `red_gen[tier]`",
              "(a queue of an older generation is worthless and is replaced)."
            ],
            "type": {
              "array": [
                {
                  "array": [
                    "u128",
                    2
                  ]
                },
                5
              ]
            }
          },
          {
            "name": "redGen",
            "type": {
              "array": [
                "u32",
                5
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "dayClosed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "settledDay",
            "type": "u64"
          },
          {
            "name": "value",
            "type": "u64"
          },
          {
            "name": "nav",
            "type": "u128"
          },
          {
            "name": "navHi",
            "type": "u128"
          },
          {
            "name": "totalSharesBefore",
            "type": "u128"
          },
          {
            "name": "minted",
            "type": "u128"
          },
          {
            "name": "burned",
            "type": "u128"
          },
          {
            "name": "owedAdded",
            "type": "u64"
          },
          {
            "name": "days",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "dayPriced",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "value",
            "type": "u64"
          },
          {
            "name": "depUsd",
            "type": "u128"
          },
          {
            "name": "sharesOut",
            "type": "u128"
          },
          {
            "name": "redShares",
            "type": "u128"
          },
          {
            "name": "usdcOut",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "deposited",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "usdc",
            "type": "u64"
          },
          {
            "name": "stock",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "entry",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "dep",
            "type": "u64"
          },
          {
            "name": "exempt",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "exit",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "red",
            "type": "u128"
          },
          {
            "name": "redGen",
            "type": "u32"
          },
          {
            "name": "exempt",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "exitResolved",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "tokens",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "initVaultArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "kind",
            "docs": [
              "0 = stable, 1 = stock."
            ],
            "type": "u8"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "valueScale",
            "type": "u64"
          },
          {
            "name": "keeper",
            "type": "pubkey"
          },
          {
            "name": "desk",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "member",
      "docs": [
        "One per vault and owner."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "shares",
            "type": "u128"
          },
          {
            "name": "depDay",
            "docs": [
              "Pending deposit (dep_day == 0: none)."
            ],
            "type": "u64"
          },
          {
            "name": "depUsdc",
            "type": "u64"
          },
          {
            "name": "depStock",
            "type": "u64"
          },
          {
            "name": "redDay",
            "docs": [
              "Pending withdrawal (red_day == 0: none)."
            ],
            "type": "u64"
          },
          {
            "name": "redShares",
            "type": "u128"
          },
          {
            "name": "owedUsdc",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "memberSynced",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "shares",
            "type": "u128"
          },
          {
            "name": "owed",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "perpCancelled",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "refund",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "perpClaimed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "tokens",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "perpEntered",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "amount",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "perpExit",
      "docs": [
        "An exit the vault queued in its perp position, mirrored here so that an exit claimed by someone else (into a",
        "token account of the Authority other than `stock_account`) is noticed and accounted for (see `resolve_exit`)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "red",
            "type": "u128"
          },
          {
            "name": "redGen",
            "type": "u32"
          },
          {
            "name": "exempt",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "perpExitRequested",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "shares",
            "type": "u128"
          }
        ]
      }
    },
    {
      "name": "pool",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "id",
            "type": "u64"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "operator",
            "type": "pubkey"
          },
          {
            "name": "guardian",
            "docs": [
              "May only reject a proposal. Pubkey::default() = none (the admin can always reject)."
            ],
            "type": "pubkey"
          },
          {
            "name": "treasury",
            "docs": [
              "Pays no fee; collects every fee as hedge-tier shares (`fee_shares` until swept into its position)."
            ],
            "type": "pubkey"
          },
          {
            "name": "feeBps",
            "type": "u16"
          },
          {
            "name": "fundingBps",
            "type": "u16"
          },
          {
            "name": "maxMoveBps",
            "docs": [
              "The operator may not propose a close more than this far from the last one; only the admin can."
            ],
            "type": "u16"
          },
          {
            "name": "disputeWindowSecs",
            "type": "i64"
          },
          {
            "name": "paused",
            "type": "bool"
          },
          {
            "name": "hedgeTier",
            "type": "u8"
          },
          {
            "name": "nTiers",
            "type": "u8"
          },
          {
            "name": "tiers",
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "tier"
                  }
                },
                5
              ]
            }
          },
          {
            "name": "lastScheduled",
            "type": "u64"
          },
          {
            "name": "lastCutoff",
            "docs": [
              "Cutoff of the last scheduled day (0 before any)."
            ],
            "type": "i64"
          },
          {
            "name": "lastSettled",
            "docs": [
              "The last day settled or skipped; days are processed strictly in order."
            ],
            "type": "u64"
          },
          {
            "name": "lastValue",
            "docs": [
              "Token value at the last settled day; 0 until the first settlement."
            ],
            "type": "u64"
          },
          {
            "name": "openEpoch",
            "docs": [
              "First scheduled day whose cutoff may still be ahead (a hint for clients, advanced lazily)."
            ],
            "type": "u64"
          },
          {
            "name": "dust",
            "docs": [
              "Rounding remainders and crumbs of wiped tiers; they stay in the vault and back nobody."
            ],
            "type": "u128"
          },
          {
            "name": "pooled",
            "docs": [
              "Tokens accepted by request_deposit and not yet withdrawn (bounded by MAX_POOL)."
            ],
            "type": "u128"
          },
          {
            "name": "skipRun",
            "docs": [
              "Days skipped in a row since the last settlement."
            ],
            "type": "u64"
          },
          {
            "name": "feeShares",
            "docs": [
              "Fee shares of the hedge tier not yet swept into the treasury's position, and their generation."
            ],
            "type": "u128"
          },
          {
            "name": "feeGen",
            "type": "u32"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "vaultBump",
            "type": "u8"
          },
          {
            "name": "userLeadSecs",
            "docs": [
              "Ordinary users' requests for a day (entries, cancels, exits) stop this long before its cutoff; the",
              "`vaults` may still request until the cutoff. 0 = until the cutoff for everyone."
            ],
            "type": "i64"
          },
          {
            "name": "vaults",
            "docs": [
              "Privileged requesters (the vaults' Authorities); Pubkey::default() = empty slot."
            ],
            "type": {
              "array": [
                "pubkey",
                2
              ]
            }
          }
        ]
      }
    },
    {
      "name": "position",
      "docs": [
        "One per user and tier."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "shares",
            "docs": [
              "Booked shares of generation `gen` (entries filled but not yet booked are in `entries`)."
            ],
            "type": "u128"
          },
          {
            "name": "gen",
            "type": "u32"
          },
          {
            "name": "nEntries",
            "type": "u8"
          },
          {
            "name": "entries",
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "entry"
                  }
                },
                8
              ]
            }
          },
          {
            "name": "nExits",
            "type": "u8"
          },
          {
            "name": "exits",
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "exit"
                  }
                },
                8
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "swept",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "from",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "tier",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "c",
            "docs": [
              "In-pool exposure multiple: holding the stock token is already +1x, a tier adds c x its holdings, long or short."
            ],
            "type": "u8"
          },
          {
            "name": "isLong",
            "type": "bool"
          },
          {
            "name": "gen",
            "docs": [
              "Bumped when the tier is wiped out; shares of an older generation are worthless."
            ],
            "type": "u32"
          },
          {
            "name": "held",
            "docs": [
              "Raw token units owned by the tier."
            ],
            "type": "u128"
          },
          {
            "name": "shares",
            "docs": [
              "All current-generation shares, booked or not, including those queued for exit."
            ],
            "type": "u128"
          }
        ]
      }
    },
    {
      "name": "toppedUp",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "usdc",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "traded",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "buyStock",
            "type": "bool"
          },
          {
            "name": "paid",
            "type": "u64"
          },
          {
            "name": "received",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "vault",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "kind",
            "docs": [
              "0 = stable (USDC, fills the short side through the hedge tier), 1 = stock (USDC + stock, Long 2x tier)."
            ],
            "type": "u8"
          },
          {
            "name": "perpPool",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "keeper",
            "type": "pubkey"
          },
          {
            "name": "desk",
            "type": "pubkey"
          },
          {
            "name": "usdcMint",
            "type": "pubkey"
          },
          {
            "name": "stockMint",
            "docs": [
              "== the perp pool's mint."
            ],
            "type": "pubkey"
          },
          {
            "name": "usdcAccount",
            "type": "pubkey"
          },
          {
            "name": "stockAccount",
            "type": "pubkey"
          },
          {
            "name": "usdcDecimals",
            "type": "u8"
          },
          {
            "name": "stockDecimals",
            "type": "u8"
          },
          {
            "name": "authBump",
            "type": "u8"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "valueScale",
            "docs": [
              "USD per whole stock token = perp Day.value / value_scale (SPY pools: 1e8)."
            ],
            "type": "u64"
          },
          {
            "name": "tradeBoundBps",
            "type": "u16"
          },
          {
            "name": "exposureSlackBps",
            "type": "u16"
          },
          {
            "name": "paused",
            "docs": [
              "Refuses deposits only."
            ],
            "type": "bool"
          },
          {
            "name": "capUsd",
            "docs": [
              "USDC raw units; 0 = no cap."
            ],
            "type": "u64"
          },
          {
            "name": "totalShares",
            "type": "u128"
          },
          {
            "name": "queuedShares",
            "docs": [
              "Shares waiting to be priced for exit (still inside total_shares)."
            ],
            "type": "u128"
          },
          {
            "name": "pendingUsdc",
            "docs": [
              "Deposits not yet priced (all open days)."
            ],
            "type": "u64"
          },
          {
            "name": "pendingStock",
            "type": "u64"
          },
          {
            "name": "owedUsdc",
            "docs": [
              "Priced withdrawals not yet claimed."
            ],
            "type": "u64"
          },
          {
            "name": "openDays",
            "docs": [
              "Perp day numbers that have a VaultDay with unpriced requests (unordered, first n_open used)."
            ],
            "type": {
              "array": [
                "u64",
                4
              ]
            }
          },
          {
            "name": "nOpen",
            "type": "u8"
          },
          {
            "name": "lastNav",
            "type": "u64"
          },
          {
            "name": "lastPricedDay",
            "type": "u64"
          },
          {
            "name": "lastValue",
            "type": "u64"
          },
          {
            "name": "stockLedger",
            "docs": [
              "Stock the vault can explain in `stock_account` (every movement through this program, measured). What the",
              "account holds above it arrived from outside (a perp claim made directly, a sweep, a donation)."
            ],
            "type": "u64"
          },
          {
            "name": "nPexits",
            "type": "u8"
          },
          {
            "name": "pexits",
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "perpExit"
                  }
                },
                8
              ]
            }
          },
          {
            "name": "usdcLedger",
            "docs": [
              "USDC in `usdc_account` the vault can explain (every movement through this program, measured). NAV, claims",
              "and trades read min(usdc_ledger, balance): USDC sent straight to the account is ignored (dust)."
            ],
            "type": "u64"
          },
          {
            "name": "turnoverBps",
            "docs": [
              "Turnover cap on desk trades: the daily part, bps of the vault's current value (≤ MAX_TURNOVER_BPS, default",
              "DEFAULT_TURNOVER_BPS)."
            ],
            "type": "u16"
          },
          {
            "name": "turnoverDay",
            "docs": [
              "The perp day (`pool.last_settled` when counting started) that `turnover_used` belongs to."
            ],
            "type": "u64"
          },
          {
            "name": "turnoverUsed",
            "docs": [
              "USDC notional of the counted desk trades (trade, hedge_buy, desk_sell) taken from the daily part since",
              "`turnover_day` became the pool's last settled day."
            ],
            "type": "u64"
          },
          {
            "name": "flowLeft",
            "docs": [
              "Flow allowance left (USDC raw): at each close `min(max(flow_left + Σ dep_usd − Σ usdc_out, 0), NAV after the",
              "close)` (priced deposits add to it, priced withdrawals take it back); used by counted trades beyond the daily",
              "part. Carried across perp days (and skips) until used."
            ],
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "vaultConfig",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "keeper",
            "fields": [
              "pubkey"
            ]
          },
          {
            "name": "desk",
            "fields": [
              "pubkey"
            ]
          },
          {
            "name": "admin",
            "fields": [
              "pubkey"
            ]
          },
          {
            "name": "paused",
            "fields": [
              "bool"
            ]
          },
          {
            "name": "capUsd",
            "fields": [
              "u64"
            ]
          },
          {
            "name": "tradeBound",
            "fields": [
              "u16"
            ]
          },
          {
            "name": "exposureSlack",
            "fields": [
              "u16"
            ]
          },
          {
            "name": "turnover",
            "fields": [
              "u16"
            ]
          }
        ]
      }
    },
    {
      "name": "vaultConfigChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "change",
            "type": {
              "defined": {
                "name": "vaultConfig"
              }
            }
          }
        ]
      }
    },
    {
      "name": "vaultCreated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "perpPool",
            "type": "pubkey"
          },
          {
            "name": "kind",
            "type": "u8"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "authority",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "vaultDay",
      "docs": [
        "One per vault and perp day that received a request."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "depUsdc",
            "type": "u64"
          },
          {
            "name": "depStock",
            "type": "u64"
          },
          {
            "name": "redShares",
            "type": "u128"
          },
          {
            "name": "priced",
            "type": "bool"
          },
          {
            "name": "value",
            "docs": [
              "Perp Day.value of the close it was priced at."
            ],
            "type": "u64"
          },
          {
            "name": "depUsd",
            "docs": [
              "dep_usdc + usd(dep_stock) at that value (rounded down)."
            ],
            "type": "u128"
          },
          {
            "name": "sharesOut",
            "type": "u128"
          },
          {
            "name": "usdcOut",
            "type": "u64"
          },
          {
            "name": "nav",
            "docs": [
              "The pre-flow NAV used for exits (rounded down) and for entries (rounded up), and the pre-flow share count."
            ],
            "type": "u128"
          },
          {
            "name": "navHi",
            "type": "u128"
          },
          {
            "name": "totalShares",
            "type": "u128"
          },
          {
            "name": "pricedAtDay",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "withdrawRequested",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "day",
            "type": "u64"
          },
          {
            "name": "shares",
            "type": "u128"
          }
        ]
      }
    }
  ]
};
