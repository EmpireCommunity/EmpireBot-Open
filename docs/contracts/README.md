# Contracts

Written before the code of every High-risk area. All are **proposed** until their threat model has no open Critical or
Major finding and the maintainers approve. Threat models are not kept in this repository. `OD-n` and `D-n` refer to
the maintainers' decision log.

| Contract | Subject | Task | Sensitive surfaces |
|---|---|---|---|
| [packages.md](packages.md) | packages, publication, composition, migrations, i18n (registry still open) | T-21 | PK-1 to PK-5 |
| [module.md](module.md) | module manifest and interaction pipeline | T-22 | MD-1 to MD-4 |
| [permissions.md](permissions.md) | staff capabilities, resolution and hierarchy | T-22 | PM-1 to PM-4 |
| [data.md](data.md) | data v1, retention and "my data" | T-22 | DT-1 to DT-5 |
| [jobs.md](jobs.md) | requests between processes and Discord actions | T-22 | JB-1 to JB-4 |
| [panel.md](panel.md) | panel login, session and API | T-22 | PN-1 to PN-5 |
| [runtime.md](runtime.md) | configuration, secrets and database roles | T-22 | RT-1 to RT-3 |

A change to a contract is announced to those who build on it and states the migration path.
