/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/sharepot_perp.json`.
 */
export type SharepotPerp = {
  "address": "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X",
  "metadata": {
    "name": "sharepotPerp",
    "version": "0.1.0",
    "spec": "0.1.0"
  },
  "instructions": [
    {
      "name": "cancelDeposit",
      "docs": [
        "Takes back `amount` (0 = all) of the caller's entry into `tier` waiting for the current day's close; the",
        "entry fee is kept. Allowed while paused."
      ],
      "discriminator": [
        207,
        37,
        219,
        229,
        183,
        50,
        54,
        245
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "day"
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
          "name": "vault",
          "writable": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "mint",
          "relations": [
            "pool"
          ]
        },
        {
          "name": "userToken",
          "writable": true
        },
        {
          "name": "user",
          "signer": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": [
        {
          "name": "tier",
          "type": "u8"
        },
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "claim",
      "docs": [
        "Withdraws the exit the position queued for `day_no` (filled at `settled_day`) to the owner's token account.",
        "Anyone may call it; also books filled entries (settled_day + remaining_accounts)."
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
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "settledDay"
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
          "name": "vault",
          "writable": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "mint",
          "relations": [
            "pool"
          ]
        },
        {
          "name": "ownerToken",
          "docs": [
            "Always the position owner's account: anyone may trigger a claim, the tokens only go to the owner."
          ],
          "writable": true
        },
        {
          "name": "tokenProgram"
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
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          }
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
              "name": "configChange"
            }
          }
        }
      ]
    },
    {
      "name": "credit",
      "docs": [
        "Books every filled entry of `owner`'s position in `tier` whose settled day is passed in remaining_accounts.",
        "Anyone (the payer funds the position account if it does not exist yet: this is how the treasury opens its",
        "hedge position to take in the fee shares waiting in the pool)."
      ],
      "discriminator": [
        142,
        77,
        185,
        18,
        241,
        32,
        255,
        252
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          }
        },
        {
          "name": "position",
          "writable": true
        },
        {
          "name": "owner"
        },
        {
          "name": "payer",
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
          "name": "tier",
          "type": "u8"
        }
      ]
    },
    {
      "name": "initPool",
      "discriminator": [
        116,
        233,
        199,
        204,
        115,
        159,
        171,
        36
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "arg",
                "path": "args.id"
              }
            ]
          }
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "pool"
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "admin",
          "writable": true,
          "signer": true
        },
        {
          "name": "tokenProgram"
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
              "name": "initArgs"
            }
          }
        }
      ]
    },
    {
      "name": "migratePool",
      "docs": [
        "Admin: grows a Pool account created before `user_lead_secs` / `vaults` were appended to the current size",
        "(the admin pays the extra rent) with those fields zero (no user lead, no vaults). Refused (AlreadyMigrated)",
        "on a pool that already has the current size."
      ],
      "discriminator": [
        55,
        170,
        171,
        123,
        210,
        69,
        39,
        172
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true
        },
        {
          "name": "admin",
          "writable": true,
          "signer": true
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "propose",
      "discriminator": [
        93,
        253,
        82,
        168,
        118,
        33,
        102,
        90
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "day"
          ]
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "signer",
          "signer": true
        }
      ],
      "args": [
        {
          "name": "value",
          "type": "u64"
        },
        {
          "name": "evidence",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "reject",
      "discriminator": [
        135,
        7,
        63,
        85,
        131,
        114,
        111,
        224
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "day"
          ]
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "signer",
          "signer": true
        }
      ],
      "args": []
    },
    {
      "name": "requestDeposit",
      "docs": [
        "Queues `amount` tokens to enter `tier` at the close of `day` (which must be the current day).",
        "remaining_accounts: settled days that filled the user's earlier entries in this tier (they get booked)."
      ],
      "discriminator": [
        243,
        202,
        197,
        215,
        135,
        97,
        213,
        109
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "day"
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
          "name": "vault",
          "writable": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "mint",
          "relations": [
            "pool"
          ]
        },
        {
          "name": "userToken",
          "writable": true
        },
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "tier",
          "type": "u8"
        },
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "requestRedeem",
      "docs": [
        "Queues `shares` of `tier` to exit at the current day's close; withdrawn with `claim` once it settles."
      ],
      "discriminator": [
        105,
        49,
        44,
        38,
        207,
        241,
        33,
        173
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "day"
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
          "name": "user",
          "signer": true
        }
      ],
      "args": [
        {
          "name": "tier",
          "type": "u8"
        },
        {
          "name": "shares",
          "type": "u128"
        }
      ]
    },
    {
      "name": "reschedule",
      "docs": [
        "Admin: moves a scheduled day's cutoff. remaining_accounts[0] = the next day (writable) unless `day` is the last."
      ],
      "discriminator": [
        111,
        17,
        199,
        112,
        91,
        39,
        49,
        118
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "day"
          ]
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "signer",
          "signer": true
        }
      ],
      "args": [
        {
          "name": "cutoff",
          "type": "i64"
        }
      ]
    },
    {
      "name": "schedule",
      "docs": [
        "Appends the next trading day with `cutoff` (operator or admin; the signer pays the day account's rent)."
      ],
      "discriminator": [
        149,
        203,
        229,
        209,
        47,
        51,
        221,
        206
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          }
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "signer",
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
          "name": "cutoff",
          "type": "i64"
        }
      ]
    },
    {
      "name": "settle",
      "docs": [
        "Anyone once the dispute window is over; the admin at once."
      ],
      "discriminator": [
        175,
        42,
        185,
        87,
        144,
        131,
        102,
        212
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "day"
          ]
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "signer",
          "signer": true
        }
      ],
      "args": []
    },
    {
      "name": "skip",
      "discriminator": [
        154,
        63,
        181,
        53,
        19,
        26,
        117,
        45
      ],
      "accounts": [
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "pool.mint",
                "account": "pool"
              },
              {
                "kind": "account",
                "path": "pool.id",
                "account": "pool"
              }
            ]
          },
          "relations": [
            "day",
            "next"
          ]
        },
        {
          "name": "day",
          "writable": true
        },
        {
          "name": "next",
          "writable": true
        },
        {
          "name": "signer",
          "signer": true
        }
      ],
      "args": []
    }
  ],
  "accounts": [
    {
      "name": "day",
      "discriminator": [
        132,
        133,
        176,
        230,
        205,
        147,
        21,
        51
      ]
    },
    {
      "name": "pool",
      "discriminator": [
        241,
        154,
        109,
        4,
        17,
        177,
        109,
        188
      ]
    },
    {
      "name": "position",
      "discriminator": [
        170,
        188,
        143,
        228,
        122,
        64,
        247,
        208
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
      "name": "configChanged",
      "discriminator": [
        147,
        25,
        86,
        98,
        98,
        77,
        78,
        192
      ]
    },
    {
      "name": "depositCancelled",
      "discriminator": [
        233,
        23,
        42,
        206,
        203,
        207,
        147,
        35
      ]
    },
    {
      "name": "depositRequested",
      "discriminator": [
        35,
        33,
        229,
        138,
        116,
        238,
        192,
        22
      ]
    },
    {
      "name": "entryBooked",
      "discriminator": [
        78,
        254,
        9,
        23,
        105,
        68,
        30,
        220
      ]
    },
    {
      "name": "poolCreated",
      "discriminator": [
        202,
        44,
        41,
        88,
        104,
        220,
        157,
        82
      ]
    },
    {
      "name": "poolMigrated",
      "discriminator": [
        250,
        204,
        24,
        195,
        37,
        253,
        152,
        6
      ]
    },
    {
      "name": "proposed",
      "discriminator": [
        216,
        37,
        138,
        141,
        130,
        208,
        180,
        153
      ]
    },
    {
      "name": "redeemRequested",
      "discriminator": [
        5,
        130,
        67,
        249,
        243,
        168,
        11,
        88
      ]
    },
    {
      "name": "rejected",
      "discriminator": [
        119,
        30,
        67,
        78,
        53,
        53,
        23,
        31
      ]
    },
    {
      "name": "rescheduled",
      "discriminator": [
        200,
        232,
        100,
        194,
        252,
        179,
        129,
        150
      ]
    },
    {
      "name": "scheduled",
      "discriminator": [
        100,
        40,
        52,
        197,
        40,
        69,
        119,
        16
      ]
    },
    {
      "name": "settled",
      "discriminator": [
        232,
        210,
        40,
        17,
        142,
        124,
        145,
        238
      ]
    },
    {
      "name": "skipped",
      "discriminator": [
        15,
        49,
        196,
        103,
        56,
        128,
        84,
        254
      ]
    },
    {
      "name": "tierWiped",
      "discriminator": [
        119,
        121,
        246,
        6,
        116,
        69,
        147,
        127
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
      "name": "notOperator",
      "msg": "only the operator or the admin"
    },
    {
      "code": 6002,
      "name": "notGuardian",
      "msg": "only the guardian or the admin"
    },
    {
      "code": 6003,
      "name": "isPaused",
      "msg": "pool paused: no new requests"
    },
    {
      "code": 6004,
      "name": "badConfig",
      "msg": "bad configuration"
    },
    {
      "code": 6005,
      "name": "badTier",
      "msg": "no such tier"
    },
    {
      "code": 6006,
      "name": "zero",
      "msg": "amount must be > 0"
    },
    {
      "code": 6007,
      "name": "noOpenDay",
      "msg": "no trading day is scheduled ahead"
    },
    {
      "code": 6008,
      "name": "wrongDay",
      "msg": "wrong day account for this action"
    },
    {
      "code": 6009,
      "name": "missingDay",
      "msg": "the next day account is required"
    },
    {
      "code": 6010,
      "name": "badCutoff",
      "msg": "bad cutoff"
    },
    {
      "code": 6011,
      "name": "outOfOrder",
      "msg": "days are processed in order"
    },
    {
      "code": 6012,
      "name": "badState",
      "msg": "bad day state"
    },
    {
      "code": 6013,
      "name": "tooEarly",
      "msg": "before the cutoff"
    },
    {
      "code": 6014,
      "name": "moveTooLarge",
      "msg": "move beyond the operator's cap: only the admin may propose it"
    },
    {
      "code": 6015,
      "name": "inDisputeWindow",
      "msg": "dispute window still open"
    },
    {
      "code": 6016,
      "name": "notSettled",
      "msg": "not settled (or this settled day did not fill it)"
    },
    {
      "code": 6017,
      "name": "nothingToClaim",
      "msg": "nothing to claim"
    },
    {
      "code": 6018,
      "name": "insufficientShares",
      "msg": "not enough shares"
    },
    {
      "code": 6019,
      "name": "bucketMismatch",
      "msg": "requests of one day must all be fee-paying or all the treasury's"
    },
    {
      "code": 6020,
      "name": "tooManyPending",
      "msg": "too many requests waiting: claim or wait for a close first"
    },
    {
      "code": 6021,
      "name": "poolFull",
      "msg": "pool full"
    },
    {
      "code": 6022,
      "name": "valueOutOfRange",
      "msg": "value out of range"
    },
    {
      "code": 6023,
      "name": "tooLate",
      "msg": "too late: the next day has closed"
    },
    {
      "code": 6024,
      "name": "tooManySkips",
      "msg": "too many days skipped in a row: propose this one"
    },
    {
      "code": 6025,
      "name": "nothingToCancel",
      "msg": "nothing to cancel"
    },
    {
      "code": 6026,
      "name": "mathOverflow",
      "msg": "arithmetic overflow"
    },
    {
      "code": 6027,
      "name": "unsupportedMint",
      "msg": "token not supported: it has an active transfer hook"
    },
    {
      "code": 6028,
      "name": "wrongPool",
      "msg": "account belongs to another pool or program"
    },
    {
      "code": 6029,
      "name": "userWindowClosed",
      "msg": "requests for this day are closed: the vaults are deciding their entries (try after the close)"
    },
    {
      "code": 6030,
      "name": "alreadyMigrated",
      "msg": "this pool already has the current layout"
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
            "name": "pool",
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
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "shares",
            "type": "u128"
          },
          {
            "name": "tokens",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "configChange",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "operator",
            "fields": [
              "pubkey"
            ]
          },
          {
            "name": "guardian",
            "fields": [
              "pubkey"
            ]
          },
          {
            "name": "treasury",
            "fields": [
              "pubkey"
            ]
          },
          {
            "name": "rates",
            "fields": [
              {
                "name": "feeBps",
                "type": "u16"
              },
              {
                "name": "fundingBps",
                "type": "u16"
              }
            ]
          },
          {
            "name": "maxMove",
            "fields": [
              "u16"
            ]
          },
          {
            "name": "disputeWindow",
            "fields": [
              "i64"
            ]
          },
          {
            "name": "paused",
            "fields": [
              "bool"
            ]
          },
          {
            "name": "admin",
            "fields": [
              "pubkey"
            ]
          },
          {
            "name": "userLead",
            "fields": [
              "i64"
            ]
          },
          {
            "name": "vaults",
            "fields": [
              {
                "array": [
                  "pubkey",
                  2
                ]
              }
            ]
          }
        ]
      }
    },
    {
      "name": "configChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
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
      "name": "depositCancelled",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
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
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "refund",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "depositRequested",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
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
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "amount",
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
      "name": "entryBooked",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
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
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "shares",
            "type": "u128"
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
      "name": "initArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "id",
            "type": "u64"
          },
          {
            "name": "operator",
            "type": "pubkey"
          },
          {
            "name": "guardian",
            "docs": [
              "Pubkey::default() = no guardian."
            ],
            "type": "pubkey"
          },
          {
            "name": "treasury",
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
            "name": "disputeWindowSecs",
            "type": "i64"
          },
          {
            "name": "nTiers",
            "type": "u8"
          },
          {
            "name": "cs",
            "type": {
              "array": [
                "u8",
                5
              ]
            }
          },
          {
            "name": "longs",
            "type": {
              "array": [
                "bool",
                5
              ]
            }
          },
          {
            "name": "hedgeTier",
            "type": "u8"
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
      "name": "poolCreated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "id",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "poolMigrated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "fromLen",
            "type": "u32"
          },
          {
            "name": "toLen",
            "type": "u32"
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
      "name": "proposed",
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
            "name": "value",
            "type": "u64"
          },
          {
            "name": "evidence",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "redeemRequested",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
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
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "shares",
            "type": "u128"
          }
        ]
      }
    },
    {
      "name": "rejected",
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
          }
        ]
      }
    },
    {
      "name": "rescheduled",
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
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "scheduled",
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
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "settled",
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
            "name": "value",
            "type": "u64"
          },
          {
            "name": "prevValue",
            "type": "u64"
          },
          {
            "name": "longExp",
            "type": "u128"
          },
          {
            "name": "shortExp",
            "type": "u128"
          },
          {
            "name": "moved",
            "type": "u128"
          },
          {
            "name": "funding",
            "type": "u128"
          },
          {
            "name": "fee",
            "type": "u128"
          }
        ]
      }
    },
    {
      "name": "skipped",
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
            "name": "rolledTo",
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
      "name": "tierWiped",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "newGen",
            "type": "u32"
          }
        ]
      }
    }
  ]
};
